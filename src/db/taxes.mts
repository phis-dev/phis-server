import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PhisPaymentMerchantActionPolicy } from "@phis/contracts/payments";
import {
  type PhisTaxGrantedOperation, type PhisTaxProfileSummary, type PhisTaxProviderFeatures, type PhisTaxRateReport,
  type PhisTaxRateSourceProbe,
} from "@phis/contracts/taxes";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import { PHIS_TAX_CORE_ADDON_ID, PHIS_TAX_GRANT_OPERATION_BITS, PHIS_TAX_PROFILE_FLAG, PHIS_TAX_RATES_SYNC_DEFAULT_DAYS } from "../lib/constants/taxes.ts";
import { formatPhisTaxRate } from "../lib/taxes/arithmetic.ts";
import type { PhisTaxRateRow } from "../lib/taxes/calculation.ts";
import { PhisTaxError, type PhisTaxProfileDraft, type PhisTaxRateRowDraft } from "../lib/taxes/validation.ts";
import type { PhisTaxActor, PhisTaxGrant, PhisTaxProfile, PhisTaxRateChange, PhisTaxRateSourceRecord, PhisTaxRegistration } from "../lib/taxes/types.ts";
import { phisUuidParam } from "./uuid-param.mts";

/**
 * `taxes:v1`'s configuration: tax profiles and their grants, a rates profile's registrations, rows and change
 * log, and the Site's rate sources in their order (TAXES.md, DB.md "Taxes"). The ledger -- checks,
 * calculations, transactions, operations -- is `tax-ledger.mts`. The same typed functions serve the engine,
 * the job and the operator CLI.
 */

type Db = Pick<PoolClient, "query">;
const DATE = (column: string, alias = column.replace(/^.*\./, "")) => `to_char(${column}, 'YYYY-MM-DD') AS ${alias}`;
const iso = (value: Date | null) => value?.toISOString() ?? null;

/* Profiles */

type ProfileRow = {
  site_id: number; key: string; provider_key: string; provider_addon_id: string | null; mode: "test" | "live"; home_country: string;
  credential_references: Record<string, string>; account_identity: string | null; revision: number; flags: number; probed_at: Date | null;
  features: PhisTaxProviderFeatures | null;
};

function profileFromRow(row: ProfileRow): PhisTaxProfile {
  return {
    siteId: row.site_id, key: row.key, providerKey: row.provider_key, providerAddonId: row.provider_addon_id, mode: row.mode, homeCountry: row.home_country,
    credentialReferences: row.credential_references, accountIdentity: row.account_identity, revision: row.revision,
    enabled: (row.flags & PHIS_TAX_PROFILE_FLAG.Enabled) !== 0, retired: (row.flags & PHIS_TAX_PROFILE_FLAG.Retired) !== 0,
    probedAt: iso(row.probed_at), features: row.features,
  };
}

export async function readPhisTaxProfile(db: Db, siteId: number, key: string, lock = false): Promise<PhisTaxProfile | null> {
  const { rows } = await db.query<ProfileRow>(`SELECT * FROM phis.tax_profiles WHERE site_id = $1 AND key = $2 ${lock ? "FOR UPDATE" : ""}`, [siteId, key]);
  return rows[0] ? profileFromRow(rows[0]) : null;
}

export async function listPhisTaxProfiles(db: Db, siteId: number): Promise<PhisTaxProfile[]> {
  const { rows } = await db.query<ProfileRow>("SELECT * FROM phis.tax_profiles WHERE site_id = $1 ORDER BY key", [siteId]);
  return rows.map(profileFromRow);
}

/** Every enabled profile of a tax service Add-on, on every Site, with the Site's key. */
export async function listActivePhisTaxProfilesOfProvider(db: Db, providerAddonId: string): Promise<{ siteKey: string; profile: PhisTaxProfile }[]> {
  const { rows } = await db.query<ProfileRow & { site_key: string }>(`SELECT p.*, s.key AS site_key FROM phis.tax_profiles p JOIN phis.sites s ON s.id = p.site_id
    WHERE p.provider_addon_id = $1 AND (p.flags & ${PHIS_TAX_PROFILE_FLAG.Enabled}) <> 0 AND (p.flags & ${PHIS_TAX_PROFILE_FLAG.Retired}) = 0
    ORDER BY p.site_id, p.key`, [providerAddonId]);
  return rows.map(row => ({ siteKey: row.site_key, profile: profileFromRow(row) }));
}

/** The profiles the consumer holds any grant on, retired ones too, by key (`listTaxProfiles`). */
export async function listPhisTaxProfilesGrantedTo(db: Db, siteId: number, consumerAddonId: string): Promise<PhisTaxProfileSummary[]> {
  const { rows } = await db.query<ProfileRow>(`SELECT p.* FROM phis.tax_profiles p
    JOIN phis.tax_profile_grants g ON g.site_id = p.site_id AND g.profile_key = p.key AND g.consumer_addon_id = $2
    WHERE p.site_id = $1 ORDER BY p.key`, [siteId, consumerAddonId]);
  return rows.map(row => {
    const profile = profileFromRow(row);
    return { profileKey: profile.key, providerKey: profile.providerKey, providerAddonId: profile.providerAddonId ?? PHIS_TAX_CORE_ADDON_ID, mode: profile.mode,
      state: profile.retired ? "retired" : profile.enabled ? "enabled" : "disabled" };
  });
}

/**
 * Adds a profile, or replaces an existing one's draft (`set`): the same engine and mode only -- another
 * engine, account or mode is a new profile -- never a retired one. A change raises the revision, disables
 * the profile and clears what was recorded of a tax service; a rates profile keeps its features, which its
 * table decides.
 */
export async function writePhisTaxProfile(pool: Pool, siteId: number, providerAddonId: string | null, draft: PhisTaxProfileDraft, replace: boolean): Promise<PhisTaxProfile> {
  return withPoolTransaction(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["tax-profile", siteId, draft.key])]);
    const previous = await readPhisTaxProfile(db, siteId, draft.key, true);
    if (!!previous !== replace) throw new PhisTaxError("invalid_input", previous ? "Tax profile already exists." : "Tax profile does not exist.");
    if (previous && (previous.providerKey !== draft.providerKey || previous.providerAddonId !== providerAddonId || previous.mode !== draft.mode || previous.retired)) {
      throw new PhisTaxError("invalid_input", "Create a new profile for another engine, account or mode; a retired profile is not reused.");
    }
    const rates = providerAddonId === null;
    await db.query(`INSERT INTO phis.tax_profiles (site_id, key, provider_key, provider_addon_id, mode, home_country, credential_references)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
      ON CONFLICT (site_id, key) DO UPDATE SET home_country = EXCLUDED.home_country, credential_references = EXCLUDED.credential_references,
        revision = phis.tax_profiles.revision + 1, flags = phis.tax_profiles.flags & ~${PHIS_TAX_PROFILE_FLAG.Enabled},
        probed_at = CASE WHEN $8 THEN phis.tax_profiles.probed_at ELSE NULL END,
        features = CASE WHEN $8 THEN phis.tax_profiles.features ELSE NULL END,
        account_identity = CASE WHEN $8 THEN phis.tax_profiles.account_identity ELSE NULL END, updated_at = NOW()`,
    [siteId, draft.key, draft.providerKey, providerAddonId, draft.mode, draft.homeCountry, JSON.stringify(draft.credentialReferences), rates]);
    return (await readPhisTaxProfile(db, siteId, draft.key))!;
  });
}

/**
 * Records what the engine declared for a profile at its revision. A tax service's account may not change
 * under the same profile (a new account is a new profile); a retired profile records nothing.
 */
export async function recordPhisTaxProfileFeatures(db: Db, profile: PhisTaxProfile, accountIdentity: string | null, features: PhisTaxProviderFeatures) {
  if (profile.providerAddonId !== null && profile.accountIdentity !== null && profile.accountIdentity !== accountIdentity) {
    throw new PhisTaxError("profile_unavailable", "The tax service answered for another account than the profile is bound to.");
  }
  const result = await db.query<{ probed_at: Date }>(`UPDATE phis.tax_profiles SET account_identity = $4, features = $5::jsonb, probed_at = NOW(), updated_at = NOW()
    WHERE site_id = $1 AND key = $2 AND revision = $3 AND (flags & ${PHIS_TAX_PROFILE_FLAG.Retired}) = 0 RETURNING probed_at`,
  [profile.siteId, profile.key, profile.revision, accountIdentity, JSON.stringify(features)]);
  if (!result.rowCount) throw new PhisTaxError("profile_unavailable", "The tax profile changed or was retired meanwhile.");
  return { profileKey: profile.key, recordedAt: result.rows[0]!.probed_at.toISOString(), features };
}

/** The right to ask the engine about an enabled profile again: at most once in `seconds`, claimed by moving `probed_at`. */
export async function claimPhisTaxProfileRefresh(db: Db, profile: PhisTaxProfile, seconds: number): Promise<"claimed" | "rate_limited" | "unavailable"> {
  const result = await db.query(`UPDATE phis.tax_profiles SET probed_at = NOW()
    WHERE site_id = $1 AND key = $2 AND revision = $3 AND (flags & ${PHIS_TAX_PROFILE_FLAG.Enabled}) <> 0 AND (flags & ${PHIS_TAX_PROFILE_FLAG.Retired}) = 0
      AND (probed_at IS NULL OR probed_at <= NOW() - $4::int * INTERVAL '1 second')`, [profile.siteId, profile.key, profile.revision, seconds]);
  if (result.rowCount) return "claimed";
  const current = await readPhisTaxProfile(db, profile.siteId, profile.key);
  return current && current.revision === profile.revision && current.enabled && !current.retired ? "rate_limited" : "unavailable";
}

/** Enables, disables or retires (for good) a profile at its revision. Enabling needs a recording. */
export async function setPhisTaxProfileState(db: Db, profile: PhisTaxProfile, state: "enabled" | "disabled" | "retired") {
  const flags = state === "enabled" ? PHIS_TAX_PROFILE_FLAG.Enabled : state === "retired" ? PHIS_TAX_PROFILE_FLAG.Retired : 0;
  const result = await db.query(`UPDATE phis.tax_profiles SET flags = $4, revision = revision + 1, updated_at = NOW()
    WHERE site_id = $1 AND key = $2 AND revision = $3 AND (flags & ${PHIS_TAX_PROFILE_FLAG.Retired}) = 0
      AND ($4 <> ${PHIS_TAX_PROFILE_FLAG.Enabled} OR (features IS NOT NULL AND probed_at IS NOT NULL))`,
  [profile.siteId, profile.key, profile.revision, flags]);
  if (!result.rowCount) throw new PhisTaxError("profile_unavailable", state === "enabled" ? "Probe the profile before enabling it; a retired profile stays retired." : "The tax profile changed or was retired meanwhile.");
}

/* Grants */

type GrantRow = { consumer_addon_id: string; operations: number; merchant_actions: { profileRefresh?: PhisPaymentMerchantActionPolicy }; granted_at: Date };
const OPERATIONS = Object.entries(PHIS_TAX_GRANT_OPERATION_BITS) as [PhisTaxGrantedOperation, number][];
function grantFromRow(row: GrantRow): PhisTaxGrant {
  return { consumerAddonId: row.consumer_addon_id, operations: OPERATIONS.filter(([, bit]) => (row.operations & bit) !== 0).map(([name]) => name),
    merchantActions: row.merchant_actions, grantedAt: row.granted_at.toISOString() };
}

export async function readPhisTaxGrant(db: Db, siteId: number, profileKey: string, consumerAddonId: string): Promise<PhisTaxGrant | null> {
  const { rows } = await db.query<GrantRow>("SELECT * FROM phis.tax_profile_grants WHERE site_id = $1 AND profile_key = $2 AND consumer_addon_id = $3",
    [siteId, profileKey, consumerAddonId]);
  return rows[0] ? grantFromRow(rows[0]) : null;
}

/** Whether the Add-on holds the operation on any profile of the Site. */
export async function hasPhisTaxGrantOperation(db: Db, siteId: number, consumerAddonId: string, operation: PhisTaxGrantedOperation): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM phis.tax_profile_grants WHERE site_id = $1 AND consumer_addon_id = $2 AND (operations & $3) <> 0 LIMIT 1",
    [siteId, consumerAddonId, PHIS_TAX_GRANT_OPERATION_BITS[operation]]);
  return rows.length > 0;
}

export async function listPhisTaxGrants(db: Db, siteId: number, profileKey: string): Promise<PhisTaxGrant[]> {
  const { rows } = await db.query<GrantRow>("SELECT * FROM phis.tax_profile_grants WHERE site_id = $1 AND profile_key = $2 ORDER BY consumer_addon_id", [siteId, profileKey]);
  return rows.map(grantFromRow);
}

export async function writePhisTaxGrant(db: Db, siteId: number, profileKey: string, grant: Omit<PhisTaxGrant, "grantedAt">) {
  const bits = grant.operations.reduce((sum, operation) => sum | PHIS_TAX_GRANT_OPERATION_BITS[operation], 0);
  await db.query(`INSERT INTO phis.tax_profile_grants (site_id, profile_key, consumer_addon_id, operations, merchant_actions) VALUES ($1, $2, $3, $4, $5::jsonb)
    ON CONFLICT (site_id, profile_key, consumer_addon_id) DO UPDATE SET operations = EXCLUDED.operations, merchant_actions = EXCLUDED.merchant_actions, granted_at = NOW()`,
  [siteId, profileKey, grant.consumerAddonId, bits, JSON.stringify(grant.merchantActions)]);
}

export async function deletePhisTaxGrant(db: Db, siteId: number, profileKey: string, consumerAddonId: string): Promise<boolean> {
  const result = await db.query("DELETE FROM phis.tax_profile_grants WHERE site_id = $1 AND profile_key = $2 AND consumer_addon_id = $3", [siteId, profileKey, consumerAddonId]);
  return (result.rowCount ?? 0) > 0;
}

/* Registrations */

type RegistrationRow = { id: string; jurisdiction: string; kind: PhisTaxRegistration["kind"]; tax_id: string | null; active_from: string; expires_at: string | null };

export async function listPhisTaxRegistrations(db: Db, siteId: number, profileKey: string): Promise<PhisTaxRegistration[]> {
  const { rows } = await db.query<RegistrationRow>(`SELECT id, jurisdiction, kind, tax_id, ${DATE("active_from")}, ${DATE("expires_at")}
    FROM phis.tax_registrations WHERE site_id = $1 AND profile_key = $2 ORDER BY jurisdiction, active_from, id`, [siteId, profileKey]);
  return rows.map(row => ({ id: row.id, jurisdiction: row.jurisdiction, kind: row.kind, taxId: row.tax_id, activeFrom: row.active_from, expiresAt: row.expires_at }));
}

export async function insertPhisTaxRegistration(db: Db, siteId: number, profileKey: string, entry: Omit<PhisTaxRegistration, "id">): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO phis.tax_registrations (id, site_id, profile_key, jurisdiction, kind, tax_id, active_from, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::date)`, [id, siteId, profileKey, entry.jurisdiction, entry.kind, entry.taxId, entry.activeFrom, entry.expiresAt]);
  return id;
}

export async function endPhisTaxRegistration(db: Db, siteId: number, profileKey: string, id: string, expiresAt: string): Promise<boolean> {
  const result = await db.query(`UPDATE phis.tax_registrations SET expires_at = $4::date
    WHERE site_id = $1 AND profile_key = $2 AND id = $3::uuid AND active_from <= $4::date`, [siteId, profileKey, phisUuidParam(id), expiresAt]);
  return (result.rowCount ?? 0) > 0;
}

/* Rates */

type RateRow = {
  id: string; country: string; region: string | null; category: PhisTaxRateRow["category"]; taxability: PhisTaxRateRow["taxability"]; rate_milli: number;
  jurisdiction: string; label: string; valid_from: string; valid_to: string | null; flags: number; checked_at: Date | null; silent_since: Date | null;
};
const rateColumns = (a = "") => `${a}id, ${a}country, ${a}region, ${a}category, ${a}taxability, ${a}rate_milli, ${a}jurisdiction, ${a}label,
  ${DATE(`${a}valid_from`)}, ${DATE(`${a}valid_to`)}, ${a}flags, ${a}checked_at, ${a}silent_since`;
const RATE_COLUMNS = rateColumns();

export type PhisStoredTaxRate = PhisTaxRateRow & { silentSince: string | null };

function rateFromRow(row: RateRow): PhisStoredTaxRate {
  return { id: row.id, country: row.country, region: row.region, category: row.category, taxability: row.taxability, rate: formatPhisTaxRate(row.rate_milli),
    rateMilli: row.rate_milli, jurisdiction: row.jurisdiction, label: row.label, validFrom: row.valid_from, validTo: row.valid_to, flags: row.flags,
    checkedAt: iso(row.checked_at), silentSince: iso(row.silent_since) };
}

/** A profile's rows: those valid on `on`, or every row (closed ones too) where `on` is `null`. */
export async function listPhisTaxRates(db: Db, siteId: number, profileKey: string, on: string | null): Promise<PhisStoredTaxRate[]> {
  const { rows } = await db.query<RateRow>(`SELECT ${RATE_COLUMNS} FROM phis.tax_rates WHERE site_id = $1 AND profile_key = $2
    AND ($3::date IS NULL OR (valid_from <= $3::date AND (valid_to IS NULL OR valid_to >= $3::date)))
    ORDER BY country, region NULLS FIRST, category, valid_from`, [siteId, profileKey, on]);
  return rows.map(rateFromRow);
}

export async function readPhisTaxRate(db: Db, siteId: number, id: string): Promise<(PhisStoredTaxRate & { profileKey: string }) | null> {
  const { rows } = await db.query<RateRow & { profile_key: string }>(`SELECT ${RATE_COLUMNS}, profile_key FROM phis.tax_rates WHERE site_id = $1 AND id = $2::uuid`, [siteId, phisUuidParam(id)]);
  return rows[0] ? { ...rateFromRow(rows[0]), profileKey: rows[0].profile_key } : null;
}

/** Serializes every write to one rates profile's table (rows, registrations, changes) in the open transaction. */
export async function lockPhisTaxRatesProfile(db: Db, siteId: number, profileKey: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["tax-rates", siteId, profileKey])]);
}

export async function insertPhisTaxRate(db: Db, siteId: number, profileKey: string, row: PhisTaxRateRowDraft & { rateMilli: number; validFrom: string; validTo: string | null }): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO phis.tax_rates (id, site_id, profile_key, country, region, category, taxability, rate_milli, jurisdiction, label, valid_from, valid_to, flags)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12::date, $13)`,
  [id, siteId, profileKey, row.country, row.region, row.category, row.taxability, row.rateMilli, row.jurisdiction, row.label, row.validFrom, row.validTo, row.flags]);
  return id;
}

export async function closePhisTaxRate(db: Db, id: string, validTo: string) {
  const result = await db.query("UPDATE phis.tax_rates SET valid_to = $2::date WHERE id = $1::uuid AND valid_from <= $2::date", [phisUuidParam(id), validTo]);
  if (!result.rowCount) throw new PhisTaxError("invalid_input", "A row is closed on or after its first day.");
}

/** A source confirmed the row as it stands. */
export async function markPhisTaxRatesChecked(db: Db, ids: readonly string[]) {
  if (ids.length) await db.query("UPDATE phis.tax_rates SET checked_at = NOW(), silent_since = NULL WHERE id = ANY($1::uuid[])", [ids]);
}

/** No source answered for the rows; the earliest silence is kept. */
export async function markPhisTaxRatesSilent(db: Db, ids: readonly string[]) {
  if (ids.length) await db.query("UPDATE phis.tax_rates SET silent_since = COALESCE(silent_since, NOW()) WHERE id = ANY($1::uuid[])", [ids]);
}

/** Every `Sourced` row of the Site's rates profiles still open on `date` (valid on it or later). */
export async function listPhisTaxSourcedRates(db: Db, siteId: number, date: string, sourcedBit: number): Promise<(PhisStoredTaxRate & { profileKey: string })[]> {
  const { rows } = await db.query<RateRow & { profile_key: string }>(`SELECT ${rateColumns("r.")}, r.profile_key FROM phis.tax_rates r
    JOIN phis.tax_profiles p ON p.site_id = r.site_id AND p.key = r.profile_key
    WHERE r.site_id = $1 AND p.provider_addon_id IS NULL AND (p.flags & ${PHIS_TAX_PROFILE_FLAG.Retired}) = 0 AND (r.flags & $3) <> 0
      AND (r.valid_to IS NULL OR r.valid_to >= $2::date) ORDER BY r.profile_key, r.country, r.category, r.valid_from`, [siteId, date, sourcedBit]);
  return rows.map(row => ({ ...rateFromRow(row), profileKey: row.profile_key }));
}

/** Sales recorded with a row on or after a date: what a confirmed change that lies in the past shows the accountant. */
export async function countPhisTaxTransactionsOnRate(db: Db, rateId: string, from: string): Promise<number> {
  const { rows } = await db.query<{ count: string }>(`SELECT count(DISTINCT t.id) AS count FROM phis.tax_transaction_lines l
    JOIN phis.tax_transactions t ON t.id = l.transaction_id JOIN phis.tax_calculations c ON c.id = t.calculation_id
    WHERE l.rate_id = $1::uuid AND t.kind = 'sale' AND c.tax_date >= $2::date`, [rateId, from]);
  return Number(rows[0]?.count ?? 0);
}

/* Changes */

type ChangeRow = {
  id: string; profile_key: string; kind: PhisTaxRateChange["kind"]; state: PhisTaxRateChange["state"]; rate_id: string | null; proposal: PhisTaxRateRowDraft | Record<string, never>;
  effective_on: string; source_key: string | null; source_answer: PhisTaxRateChange["sourceAnswer"]; proposed_by: PhisTaxRateChange["proposedBy"];
  proposed_by_user_id: number | null; proposed_at: Date; decided_by: PhisTaxRateChange["decidedBy"]; decided_by_user_id: number | null; decided_at: Date | null;
  reason: string | null; opened_rate_id: string | null;
};
const CHANGE_COLUMNS = `id, profile_key, kind, state, rate_id, proposal, ${DATE("effective_on")}, source_key, source_answer, proposed_by, proposed_by_user_id,
  proposed_at, decided_by, decided_by_user_id, decided_at, reason, opened_rate_id`;

function changeFromRow(row: ChangeRow): PhisTaxRateChange {
  return { id: row.id, profileKey: row.profile_key, kind: row.kind, state: row.state, rateId: row.rate_id,
    proposal: row.kind === "close" ? null : row.proposal as PhisTaxRateRowDraft, effectiveOn: row.effective_on, sourceKey: row.source_key,
    sourceAnswer: row.source_answer, proposedBy: row.proposed_by, proposedByUserId: row.proposed_by_user_id, proposedAt: row.proposed_at.toISOString(),
    decidedBy: row.decided_by, decidedByUserId: row.decided_by_user_id, decidedAt: iso(row.decided_at), reason: row.reason, openedRateId: row.opened_rate_id };
}

export async function insertPhisTaxRateChange(db: Db, siteId: number, change: {
  profileKey: string; kind: PhisTaxRateChange["kind"]; rateId: string | null; proposal: PhisTaxRateRowDraft | null; effectiveOn: string;
  proposer: PhisTaxActor | { kind: "source"; sourceKey: string; answer: { date: string; report: PhisTaxRateReport } };
}): Promise<PhisTaxRateChange> {
  const id = randomUUID();
  const by = change.proposer.kind;
  const { rows } = await db.query<ChangeRow>(`INSERT INTO phis.tax_rate_changes (id, site_id, profile_key, kind, rate_id, proposal, effective_on, source_key, source_answer,
      proposed_by, proposed_by_user_id)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::date, $8, $9::jsonb, $10, $11) RETURNING ${CHANGE_COLUMNS}`,
  [id, siteId, change.profileKey, change.kind, change.rateId, JSON.stringify(change.proposal ?? {}), change.effectiveOn,
    change.proposer.kind === "source" ? change.proposer.sourceKey : null, change.proposer.kind === "source" ? JSON.stringify(change.proposer.answer) : null,
    by, change.proposer.kind === "user" ? change.proposer.userId : null]);
  return changeFromRow(rows[0]!);
}

export async function readPhisTaxRateChange(db: Db, siteId: number, id: string, lock = false): Promise<PhisTaxRateChange | null> {
  const { rows } = await db.query<ChangeRow>(`SELECT ${CHANGE_COLUMNS} FROM phis.tax_rate_changes WHERE site_id = $1 AND id = $2::uuid ${lock ? "FOR UPDATE" : ""}`, [siteId, phisUuidParam(id)]);
  return rows[0] ? changeFromRow(rows[0]) : null;
}

/**
 * The change log, newest first. `after` is the id of the last change a page answered: the next page starts
 * behind it (the Accounting list's cursor); a change of another Site names no position and answers nothing.
 */
export async function listPhisTaxRateChanges(db: Db, siteId: number, filter: {
  profileKey?: string | null; state?: PhisTaxRateChange["state"] | null; limit?: number; after?: string | null;
}): Promise<PhisTaxRateChange[]> {
  const { rows } = await db.query<ChangeRow>(`SELECT ${CHANGE_COLUMNS} FROM phis.tax_rate_changes WHERE site_id = $1
    AND ($2::text IS NULL OR profile_key = $2) AND ($3::text IS NULL OR state = $3)
    AND ($5::uuid IS NULL OR (proposed_at, id) < (SELECT c.proposed_at, c.id FROM phis.tax_rate_changes c WHERE c.site_id = $1 AND c.id = $5::uuid))
    ORDER BY proposed_at DESC, id DESC LIMIT $4`,
  [siteId, filter.profileKey ?? null, filter.state ?? null, filter.limit ?? 200, filter.after ?? null]);
  return rows.map(changeFromRow);
}

/** How many changes wait for a person on a Site (state `proposed`): what the notice of proposed rates counts. */
export async function countPhisTaxRateChangesProposed(db: Db, siteId: number): Promise<number> {
  const { rows } = await db.query<{ waiting: number }>(
    `SELECT COUNT(*)::int AS waiting FROM phis.tax_rate_changes WHERE site_id = $1 AND state = 'proposed'`, [siteId]);
  return rows[0]?.waiting ?? 0;
}

/** The pending change of a row, if any. */
export async function findPendingPhisTaxRateChange(db: Db, rateId: string): Promise<PhisTaxRateChange | null> {
  const { rows } = await db.query<ChangeRow>(`SELECT ${CHANGE_COLUMNS} FROM phis.tax_rate_changes WHERE rate_id = $1::uuid AND state = 'proposed' FOR UPDATE`, [rateId]);
  return rows[0] ? changeFromRow(rows[0]) : null;
}

export async function decidePhisTaxRateChange(db: Db, id: string, decision: {
  state: "confirmed" | "rejected" | "superseded"; decider: PhisTaxActor | null; reason: string | null; openedRateId: string | null; effectiveOn?: string;
}) {
  const result = await db.query(`UPDATE phis.tax_rate_changes SET state = $2, decided_by = $3, decided_by_user_id = $4, decided_at = NOW(), reason = $5,
      opened_rate_id = $6, effective_on = COALESCE($7::date, effective_on)
    WHERE id = $1::uuid AND state = 'proposed'`,
  [phisUuidParam(id), decision.state, decision.decider?.kind ?? null, decision.decider?.kind === "user" ? decision.decider.userId : null, decision.reason, decision.openedRateId,
    decision.effectiveOn ?? null]);
  if (!result.rowCount) throw new PhisTaxError("invalid_state", "The change was decided meanwhile.");
}

/* Rate sources and their order */

type SourceRow = {
  site_id: number; key: string; provider_addon_id: string; provider_key: string; credential_references: Record<string, string>; position: number;
  probe: PhisTaxRateSourceProbe | null; probed_at: Date | null;
};
function sourceFromRow(row: SourceRow): PhisTaxRateSourceRecord {
  return { siteId: row.site_id, key: row.key, providerAddonId: row.provider_addon_id, providerKey: row.provider_key, credentialReferences: row.credential_references,
    position: row.position, probe: row.probe, probedAt: iso(row.probed_at) };
}

/** The Site's sources in the administrator's order, first first. */
export async function listPhisTaxRateSources(db: Db, siteId: number): Promise<PhisTaxRateSourceRecord[]> {
  const { rows } = await db.query<SourceRow>("SELECT * FROM phis.tax_rate_sources WHERE site_id = $1 ORDER BY position", [siteId]);
  return rows.map(sourceFromRow);
}

export async function readPhisTaxRateSource(db: Db, siteId: number, key: string): Promise<PhisTaxRateSourceRecord | null> {
  const { rows } = await db.query<SourceRow>("SELECT * FROM phis.tax_rate_sources WHERE site_id = $1 AND key = $2", [siteId, key]);
  return rows[0] ? sourceFromRow(rows[0]) : null;
}

/** Adds a source at a position of the order (last where `null`), moving the later ones down. */
export async function insertPhisTaxRateSource(pool: Pool, source: Omit<PhisTaxRateSourceRecord, "position" | "probedAt"> & { position: number | null }) {
  return withPoolTransaction(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["tax-rate-sources", source.siteId])]);
    if (await readPhisTaxRateSource(db, source.siteId, source.key)) throw new PhisTaxError("invalid_input", "A rate source of this key exists.");
    const { rows } = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM phis.tax_rate_sources WHERE site_id = $1", [source.siteId]);
    const count = rows[0]!.count;
    const position = source.position === null ? count + 1 : Math.min(Math.max(1, source.position), count + 1);
    await db.query("UPDATE phis.tax_rate_sources SET position = position + 1 WHERE site_id = $1 AND position >= $2", [source.siteId, position]);
    await db.query(`INSERT INTO phis.tax_rate_sources (site_id, key, provider_addon_id, provider_key, credential_references, position, probe, probed_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, CASE WHEN $7::jsonb IS NULL THEN NULL ELSE NOW() END)`,
    [source.siteId, source.key, source.providerAddonId, source.providerKey, JSON.stringify(source.credentialReferences), position,
      source.probe ? JSON.stringify(source.probe) : null]);
    return (await readPhisTaxRateSource(db, source.siteId, source.key))!;
  });
}

export async function deletePhisTaxRateSource(pool: Pool, siteId: number, key: string): Promise<boolean> {
  return withPoolTransaction(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["tax-rate-sources", siteId])]);
    const { rows } = await db.query<{ position: number }>("DELETE FROM phis.tax_rate_sources WHERE site_id = $1 AND key = $2 RETURNING position", [siteId, key]);
    if (!rows[0]) return false;
    await db.query("UPDATE phis.tax_rate_sources SET position = position - 1 WHERE site_id = $1 AND position > $2", [siteId, rows[0].position]);
    return true;
  });
}

/** The whole order at once: every configured source named exactly once, first first. */
export async function orderPhisTaxRateSources(pool: Pool, siteId: number, keys: readonly string[]) {
  return withPoolTransaction(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["tax-rate-sources", siteId])]);
    const present = (await listPhisTaxRateSources(db, siteId)).map(source => source.key);
    if (keys.length !== present.length || new Set(keys).size !== keys.length || keys.some(key => !present.includes(key))) {
      throw new PhisTaxError("invalid_input", `Name every rate source of the Site once, in order: ${present.join(", ") || "(none)"}.`);
    }
    for (const [index, key] of keys.entries()) await db.query("UPDATE phis.tax_rate_sources SET position = $3 WHERE site_id = $1 AND key = $2", [siteId, key, index + 1]);
    return listPhisTaxRateSources(db, siteId);
  });
}

export async function recordPhisTaxRateSourceProbe(db: Db, siteId: number, key: string, probe: PhisTaxRateSourceProbe) {
  await db.query("UPDATE phis.tax_rate_sources SET probe = $3::jsonb, probed_at = NOW() WHERE site_id = $1 AND key = $2", [siteId, key, JSON.stringify(probe)]);
}

/* The schedule of `taxes.rates.sync` */

export async function readPhisTaxRateSync(db: Db, siteId: number): Promise<{ everyDays: number; lastRunAt: string | null; lastResult: unknown }> {
  const { rows } = await db.query<{ every_days: number; last_run_at: Date | null; last_result: unknown }>("SELECT * FROM phis.tax_rate_sync WHERE site_id = $1", [siteId]);
  return rows[0] ? { everyDays: rows[0].every_days, lastRunAt: iso(rows[0].last_run_at), lastResult: rows[0].last_result }
    : { everyDays: PHIS_TAX_RATES_SYNC_DEFAULT_DAYS, lastRunAt: null, lastResult: null };
}

export async function setPhisTaxRateSyncEvery(db: Db, siteId: number, everyDays: number) {
  await db.query(`INSERT INTO phis.tax_rate_sync (site_id, every_days) VALUES ($1, $2) ON CONFLICT (site_id) DO UPDATE SET every_days = EXCLUDED.every_days`, [siteId, everyDays]);
}

export async function writePhisTaxRateSyncRun(db: Db, siteId: number, result: unknown) {
  await db.query(`INSERT INTO phis.tax_rate_sync (site_id, last_run_at, last_result) VALUES ($1, NOW(), $2::jsonb)
    ON CONFLICT (site_id) DO UPDATE SET last_run_at = NOW(), last_result = EXCLUDED.last_result`, [siteId, JSON.stringify(result)]);
}

/**
 * Claims a "Check now" of the Site's sources: at most one run in `seconds`, counted from the last run of the
 * job or a person. Answers `false` while one ran within that time. The claim is the run's start; the run
 * itself writes its end and result (`writePhisTaxRateSyncRun`).
 */
export async function claimPhisTaxRateSyncCheck(db: Db, siteId: number, seconds: number): Promise<boolean> {
  const { rows } = await db.query(`INSERT INTO phis.tax_rate_sync (site_id, last_run_at) VALUES ($1, NOW())
    ON CONFLICT (site_id) DO UPDATE SET last_run_at = NOW()
      WHERE phis.tax_rate_sync.last_run_at IS NULL OR phis.tax_rate_sync.last_run_at <= NOW() - make_interval(secs => $2)
    RETURNING site_id`, [siteId, seconds]);
  return rows.length === 1;
}

/**
 * The Sites whose sources are due: a source configured and the last run at least `every_days` ago (or none
 * yet), with each Site's key and time zone.
 */
export async function listDuePhisTaxRateSyncSites(db: Db): Promise<{ siteId: number; siteKey: string; timeZone: string }[]> {
  const { rows } = await db.query<{ id: number; key: string; time_zone: string }>(`SELECT s.id, s.key, s.time_zone FROM phis.sites s
    LEFT JOIN phis.tax_rate_sync y ON y.site_id = s.id
    WHERE EXISTS (SELECT 1 FROM phis.tax_rate_sources r WHERE r.site_id = s.id)
      AND (y.last_run_at IS NULL OR y.last_run_at <= NOW() - make_interval(days => COALESCE(y.every_days, ${PHIS_TAX_RATES_SYNC_DEFAULT_DAYS})) + INTERVAL '1 hour')
    ORDER BY s.id`);
  return rows.map(row => ({ siteId: row.id, siteKey: row.key, timeZone: row.time_zone }));
}

/** A Site's key and time zone, which every tax date is read in. */
export async function readPhisTaxSite(db: Db, siteId: number): Promise<{ key: string; timeZone: string } | null> {
  const { rows } = await db.query<{ key: string; time_zone: string }>("SELECT key, time_zone FROM phis.sites WHERE id = $1", [siteId]);
  return rows[0] ? { key: rows[0].key, timeZone: rows[0].time_zone } : null;
}
