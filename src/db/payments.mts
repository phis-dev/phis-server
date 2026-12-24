import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { PhisPaymentFlag, type PhisPayment, type PhisPaymentProfileDraft, type PhisPaymentProfileFeatures, type PhisPaymentProfileSummary } from "@phis/contracts/payments";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import { PHIS_PAYMENT_LEASE_SECONDS } from "../lib/constants/payments.ts";
import { phisAddonReadyOnSiteSql } from "../lib/constants/server-addons.ts";
import { PhisPaymentError, requirePhisPaymentReference } from "../lib/payments/validation.ts";
import type {
  PhisPaymentProfile, PhisPaymentReceipt, PhisPaymentScope, PhisStoredPayment, PhisStoredPaymentMethod,
  PhisNewPaymentOperation, PhisStoredPaymentOperation, PhisStoredPaymentRefund,
} from "../lib/payments/types.ts";
import { phisUuidParam } from "./uuid-param.mts";

type Db = Pick<PoolClient, "query">;
type PaymentRow = {
  site_id: number; consumer_addon_id: string; provider_key: string; merchant_identity: string;
  profile_revision: number; currency_exponent: number; binding: PhisStoredPayment["binding"];
  method_features: PhisStoredPayment["features"]; record: PhisStoredPayment["record"]; generation: number; lease_token: string | null; lease_until: Date | null; notified_generation: number | null;
  dispute: PhisStoredPayment["dispute"];
  document_subject: string | null; document_label: string | null;
};
/** `PhisPaymentFlag.ReconciliationRequired` of a payment row's record, in SQL. */
export const PAYMENT_RECONCILIATION_SQL = (alias: string) => `((COALESCE((${alias}.record->>'flags')::int, 0) & ${PhisPaymentFlag.ReconciliationRequired}) <> 0)`;
function paymentFromRow(row: PaymentRow): PhisStoredPayment {
  return { siteId: row.site_id, consumerAddonId: row.consumer_addon_id, providerKey: row.provider_key,
    merchantIdentity: row.merchant_identity, profileRevision: row.profile_revision, currencyExponent: row.currency_exponent,
    features: row.method_features, binding: row.binding, record: row.record,
    generation: Number(row.generation), leaseToken: row.lease_token, leaseUntil: row.lease_until,
    notifiedGeneration: row.notified_generation === null ? null : Number(row.notified_generation),
    dispute: row.dispute, documentSubject: row.document_subject, documentLabel: row.document_label };
}

export async function readPhisPaymentProfile(db: Db, siteId: number, key: string, lock = false): Promise<PhisPaymentProfile | null> {
  const { rows } = await db.query<{
    draft: PhisPaymentProfileDraft; provider_addon_id: string; merchant_identity: string | null;
    revision: number; enabled: boolean; retired: boolean; probed_at: Date | null; features: Record<string, PhisPaymentProfileFeatures> | null;
  }>(`SELECT * FROM phis.payment_profiles WHERE site_id = $1 AND key = $2 ${lock ? "FOR SHARE" : ""}`, [siteId, key]);
  const row = rows[0];
  return row ? { ...row.draft, siteId, providerAddonId: row.provider_addon_id, merchantIdentity: row.merchant_identity,
    revision: row.revision, enabled: row.enabled, retired: row.retired, probedAt: row.probed_at?.toISOString() ?? null, features: row.features } : null;
}

export async function listPhisPaymentProfiles(db: Db, siteId: number): Promise<PhisPaymentProfile[]> {
  const { rows } = await db.query<{ key: string }>("SELECT key FROM phis.payment_profiles WHERE site_id = $1 ORDER BY key", [siteId]);
  const result: PhisPaymentProfile[] = [];
  for (const row of rows) { const profile = await readPhisPaymentProfile(db, siteId, row.key); if (profile) result.push(profile); }
  return result;
}

/**
 * The Site's profiles whose grant for the consumer holds `read`, or that name it among their observers,
 * retired ones too, by key: what `listProfiles` answers. One statement, reading the grant from the draft
 * as the engine's `granted` reads it -- a draft holds at most one grant per consumer.
 */
export async function listPhisPaymentProfilesGrantedTo(db: Db, siteId: number, consumerAddonId: string): Promise<PhisPaymentProfileSummary[]> {
  const { rows } = await db.query<{ key: string; provider_key: string; provider_addon_id: string; mode: "test" | "live"; enabled: boolean; retired: boolean }>(
    `SELECT p.key, p.draft->>'providerKey' AS provider_key, p.provider_addon_id, p.draft->>'mode' AS mode, p.enabled, p.retired
     FROM phis.payment_profiles p
     WHERE p.site_id = $1 AND (EXISTS (SELECT 1 FROM jsonb_array_elements(p.draft->'grants') g
       WHERE g->>'consumerAddonId' = $2 AND g->'operations' ? 'read')
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p.draft->'observers') o WHERE o->>'observerAddonId' = $2))
     ORDER BY p.key`, [siteId, consumerAddonId]);
  return rows.map(row => ({ profileKey: row.key, providerKey: row.provider_key, providerAddonId: row.provider_addon_id, mode: row.mode,
    state: row.retired ? "retired" : row.enabled ? "enabled" : "disabled" }));
}

export async function writePhisPaymentProfile(pool: Pool, siteId: number, providerAddonId: string, draft: PhisPaymentProfileDraft, replace: boolean) {
  return withPoolTransaction(pool, async db => {
    // Serializes add/set/retire even before the profile row exists.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["payment-profile", siteId, draft.key])]);
    const previous = await readPhisPaymentProfile(db, siteId, draft.key, true);
    if (!!previous !== replace) throw new PhisPaymentError("invalid_input", previous ? "Payment profile already exists." : "Payment profile does not exist.");
    if (previous && (previous.providerKey !== draft.providerKey || previous.providerAddonId !== providerAddonId || previous.mode !== draft.mode || previous.retired)) {
      throw new PhisPaymentError("invalid_input", "Create a new profile for another provider, merchant or mode; retired profiles cannot be reused.");
    }
    await db.query(`INSERT INTO phis.payment_profiles (site_id, key, provider_addon_id, draft)
      VALUES ($1, $2, $3, $4::jsonb)
      ON CONFLICT (site_id, key) DO UPDATE SET draft = EXCLUDED.draft,
        revision = phis.payment_profiles.revision + 1, enabled = FALSE, probed_at = NULL, features = NULL`,
      [siteId, draft.key, providerAddonId, JSON.stringify(draft)]);
    return (await readPhisPaymentProfile(db, siteId, draft.key))!;
  });
}

/** Every enabled profile a Provider Add-on serves, on every Site, with the Site's key. */
export async function listActivePhisPaymentProfilesOfProvider(db: Db, providerAddonId: string): Promise<{ siteKey: string; profile: PhisPaymentProfile }[]> {
  const { rows } = await db.query<{ site_id: number; site_key: string; key: string }>(`SELECT p.site_id, s.key AS site_key, p.key
    FROM phis.payment_profiles p JOIN phis.sites s ON s.id = p.site_id
    WHERE p.provider_addon_id = $1 AND p.enabled AND NOT p.retired ORDER BY p.site_id, p.key`, [providerAddonId]);
  const result: { siteKey: string; profile: PhisPaymentProfile }[] = [];
  for (const row of rows) { const profile = await readPhisPaymentProfile(db, row.site_id, row.key); if (profile) result.push({ siteKey: row.site_key, profile }); }
  return result;
}

/**
 * Records what the Provider declared in one currency, per pricing policy, beside what it declared in the
 * others, and answers the recording as stored. `probed_at` is the last time Core asked about the profile in
 * any currency; each currency keeps its own `probedAt`. Not a revision: a payment being created under the
 * profile goes on.
 */
export async function recordPhisPaymentProfileFeatures(db: Db, profile: PhisPaymentProfile, merchantIdentity: string, mode: "test" | "live",
  currency: string, policies: PhisPaymentProfileFeatures["policies"]): Promise<PhisPaymentProfileFeatures> {
  requirePhisPaymentReference(merchantIdentity);
  if (mode !== profile.mode || (profile.merchantIdentity !== null && profile.merchantIdentity !== merchantIdentity)) throw new PhisPaymentError("profile_unavailable");
  const result = await db.query<{ recording: PhisPaymentProfileFeatures }>(`UPDATE phis.payment_profiles SET merchant_identity = $4, probed_at = NOW(),
      features = COALESCE(features, '{}'::jsonb) || jsonb_build_object($5::text, jsonb_build_object('currency', $5::text,
        'probedAt', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'policies', $6::jsonb))
    WHERE site_id = $1 AND key = $2 AND revision = $3 AND NOT retired
    RETURNING features -> $5::text AS recording`,
  [profile.siteId, profile.key, profile.revision, merchantIdentity, currency, JSON.stringify(policies)]);
  if (!result.rowCount) throw new PhisPaymentError("profile_unavailable");
  return result.rows[0]!.recording;
}

/**
 * Claims the right to ask the Provider about an enabled profile again: at most once in `seconds`,
 * counted from the last time Core asked (`probed_at`). The claim is the asking, so of two refreshes at
 * once one asks and the other is told too soon; a Provider that then fails has still been asked.
 */
export async function claimPhisPaymentProfileRefresh(db: Db, profile: PhisPaymentProfile, seconds: number): Promise<"claimed" | "rate_limited" | "unavailable"> {
  const result = await db.query(`UPDATE phis.payment_profiles SET probed_at = NOW()
    WHERE site_id = $1 AND key = $2 AND revision = $3 AND enabled AND NOT retired
      AND (probed_at IS NULL OR probed_at <= NOW() - $4::int * INTERVAL '1 second')`, [profile.siteId, profile.key, profile.revision, seconds]);
  if (result.rowCount) return "claimed";
  const current = await readPhisPaymentProfile(db, profile.siteId, profile.key);
  return current && current.revision === profile.revision && current.enabled && !current.retired ? "rate_limited" : "unavailable";
}

export async function setPhisPaymentProfileEnabled(db: Db, profile: PhisPaymentProfile, enabled: boolean, retire = false) {
  const result = await db.query(`UPDATE phis.payment_profiles SET enabled = $4, retired = retired OR $5, revision = revision + 1
    WHERE site_id = $1 AND key = $2 AND revision = $3
      AND (NOT $4 OR (merchant_identity IS NOT NULL AND probed_at IS NOT NULL AND NOT retired))`,
    [profile.siteId, profile.key, profile.revision, enabled, retire]);
  if (!result.rowCount) throw new PhisPaymentError("profile_unavailable");
}

export async function readPhisPayment(db: Db, siteId: number, id: string, consumerAddonId: string | null = null, lock = false): Promise<PhisStoredPayment | null> {
  const { rows } = await db.query<PaymentRow>(`SELECT * FROM phis.payments WHERE site_id = $1 AND id = $2::uuid
    AND ($3::text IS NULL OR consumer_addon_id = $3) ${lock ? "FOR UPDATE" : ""}`, [siteId, phisUuidParam(id), consumerAddonId]);
  return rows[0] ? paymentFromRow(rows[0]) : null;
}

/**
 * Whether money would have been paid back before the payment existed: by the day in the Site's time zone,
 * because a person states the day they paid and it is sent as that day's start.
 */
export async function isPhisPaymentPaidBackBeforeIt(db: Db, siteId: number, paymentId: string, paidAt: string): Promise<boolean> {
  const { rows } = await db.query<{ before: boolean }>(`SELECT ($3::timestamptz AT TIME ZONE s.time_zone)::date < (p.created_at AT TIME ZONE s.time_zone)::date AS before
    FROM phis.payments p JOIN phis.sites s ON s.id = p.site_id WHERE p.site_id = $1 AND p.id = $2::uuid`, [siteId, phisUuidParam(paymentId), paidAt]);
  return rows[0]!.before;
}

/** The payment a notification names; `several` where two answer to the reference (an id and another's binding). */
export async function findPhisPaymentForNotification(db: Db, siteId: number, profileKey: string, reference: string): Promise<PhisStoredPayment | "several" | null> {
  const { rows } = await db.query<PaymentRow>(`SELECT * FROM phis.payments WHERE site_id = $1 AND profile_key = $2
    AND (id = $4::uuid OR binding->>'reference' = $3) LIMIT 2`, [siteId, profileKey, reference, phisUuidParam(reference)]);
  return rows.length > 1 ? "several" : rows[0] ? paymentFromRow(rows[0]) : null;
}

/** Whether a creation under the profile is unresolved and has no binding yet, so a Provider's own reference cannot be matched. */
export async function hasUnboundUnresolvedPhisPayment(db: Db, siteId: number, profileKey: string): Promise<boolean> {
  const { rowCount } = await db.query(`SELECT 1 FROM phis.payments p WHERE p.site_id = $1 AND p.profile_key = $2 AND p.binding IS NULL
    AND EXISTS (SELECT 1 FROM phis.payment_operations o WHERE o.payment_id = p.id AND o.record->>'action' IN ('create','charge')
      AND o.record->>'state' IN ('reserved','pending','indeterminate')) LIMIT 1`, [siteId, profileKey]);
  return (rowCount ?? 0) > 0;
}

const OPERATION_COLUMNS = "record, command, request, first_possible_submission_at, idempotency_key";
type OperationRow = Pick<PhisStoredPaymentOperation, "record" | "command" | "request"> & { first_possible_submission_at: Date; idempotency_key: string };
const operationFromRow = (row: OperationRow): PhisStoredPaymentOperation => ({ record: row.record, command: row.command, request: row.request,
  submittedAt: row.first_possible_submission_at.toISOString(), idempotencyKey: row.idempotency_key });

export async function readPhisPaymentOperation(db: Db, id: string, scope?: PhisPaymentScope): Promise<PhisStoredPaymentOperation | null> {
  const { rows } = await db.query<OperationRow>(`SELECT ${OPERATION_COLUMNS} FROM phis.payment_operations
    WHERE id = $1::uuid AND ($2::smallint IS NULL OR site_id = $2) AND ($3::text IS NULL OR consumer_addon_id = $3)`,
    [phisUuidParam(id), scope?.siteId ?? null, scope?.consumerAddonId ?? null]);
  return rows[0] ? operationFromRow(rows[0]) : null;
}

/** A refund's record carries the key its consumer asked for it with, read from its operation and never stored beside it. */
/** `recorded` is put together from its columns when the row is read, as the key is. */
const REFUND_COLUMNS = "r.record, r.operation_id, r.binding, o.idempotency_key, r.recorded_paid_at, r.recorded_note, s.reference AS recorded_by";
const REFUND_JOIN = `phis.payment_refunds r LEFT JOIN phis.payment_operations o ON o.id = r.operation_id
  LEFT JOIN phis.entitlement_subjects s ON s.id = r.recorded_by_subject_id`;
type RefundRow = { record: Omit<PhisStoredPaymentRefund["record"], "idempotencyKey" | "recorded">; operation_id: string | null; binding: PhisStoredPaymentRefund["binding"];
  idempotency_key: string | null; recorded_paid_at: Date | null; recorded_note: string | null; recorded_by: string | null };
const refundFromRow = (row: RefundRow): PhisStoredPaymentRefund => ({
  record: { ...row.record, idempotencyKey: row.idempotency_key,
    recorded: row.recorded_paid_at === null ? null : { paidAt: row.recorded_paid_at.toISOString(), note: row.recorded_note!, recordedBy: row.recorded_by } },
  operationId: row.operation_id, binding: row.binding,
});

/** A refund of a payment of the Site, of one consumer's payments where `consumerAddonId` is given; with the payment's consumer. */
export async function readPhisPaymentRefund(db: Db, id: string, scope: { siteId: number; consumerAddonId: string | null }): Promise<(PhisStoredPaymentRefund & { consumerAddonId: string }) | null> {
  const { rows } = await db.query<RefundRow & { consumer_addon_id: string }>(
    `SELECT ${REFUND_COLUMNS}, p.consumer_addon_id FROM ${REFUND_JOIN} JOIN phis.payments p ON p.id = r.payment_id
     WHERE r.id = $1::uuid AND p.site_id = $2 AND ($3::text IS NULL OR p.consumer_addon_id = $3)`, [phisUuidParam(id), scope.siteId, scope.consumerAddonId]);
  return rows[0] ? { ...refundFromRow(rows[0]), consumerAddonId: rows[0].consumer_addon_id } : null;
}

/**
 * One page of a profile's payments, newest first by creation and then id (`listPayments`): every
 * consumer's, or one consumer's where `consumerAddonId` is given. `after` is the position of the last
 * payment of the previous page; `next` is this page's last position where another page follows.
 */
export async function listPhisPayments(db: Db, input: {
  siteId: number; profileKey: string; consumerAddonId: string | null; after: { createdAt: string; id: string } | null; limit: number;
}): Promise<{ payments: PhisPayment[]; next: { createdAt: string; id: string } | null }> {
  const { rows } = await db.query<{ record: PhisPayment; created: string; id: string }>(
    `SELECT record, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created, id::text AS id
     FROM phis.payments
     WHERE site_id = $1 AND profile_key = $2 AND ($3::text IS NULL OR consumer_addon_id = $3)
       AND ($4::timestamptz IS NULL OR (created_at, id) < ($4::timestamptz, $5::uuid))
     ORDER BY created_at DESC, id DESC
     LIMIT $6`,
    [input.siteId, input.profileKey, input.consumerAddonId, input.after?.createdAt ?? null, input.after?.id ?? null, input.limit + 1]);
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  return { payments: page.map(row => row.record), next: rows.length > input.limit && last ? { createdAt: last.created, id: last.id } : null };
}

export async function listPhisPaymentOperations(db: Db, paymentId: string): Promise<PhisStoredPaymentOperation[]> {
  return (await db.query<OperationRow>(`SELECT ${OPERATION_COLUMNS} FROM phis.payment_operations WHERE payment_id = $1 ORDER BY first_possible_submission_at, id`, [paymentId]))
    .rows.map(operationFromRow);
}
/** Oldest first; a payment has at most `PHIS_PAYMENT_MAX_REFUNDS`. */
export async function listPhisPaymentRefunds(db: Db, paymentId: string): Promise<PhisStoredPaymentRefund[]> {
  return (await db.query<RefundRow>(`SELECT ${REFUND_COLUMNS} FROM ${REFUND_JOIN} WHERE r.payment_id = $1 ORDER BY r.created_at, r.id`, [paymentId]))
    .rows.map(refundFromRow);
}

export async function findPhisPaymentIdempotency(db: Db, scope: PhisPaymentScope, action: string, key: string): Promise<PhisStoredPaymentOperation | null> {
  // Also serializes a first create before there is any payment row to lock.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["payment-operation", scope.siteId, scope.consumerAddonId, action, key])]);
  const { rows } = await db.query<OperationRow>(`SELECT ${OPERATION_COLUMNS} FROM phis.payment_operations
    WHERE site_id = $1 AND consumer_addon_id = $2 AND action = $3 AND idempotency_key = $4`, [scope.siteId, scope.consumerAddonId, action, key]);
  return rows[0] ? operationFromRow(rows[0]) : null;
}

export async function insertPhisPayment(db: Db, payment: PhisStoredPayment) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["payment-reference", payment.siteId, payment.consumerAddonId, payment.record.reference])]);
  const active = await db.query(`SELECT p.id FROM phis.payments p WHERE p.site_id = $1 AND p.consumer_addon_id = $2 AND p.record->>'reference' = $3
    AND (p.record->>'status' NOT IN ('failed','expired','canceled') OR ${PAYMENT_RECONCILIATION_SQL("p")}) LIMIT 1`,
    [payment.siteId, payment.consumerAddonId, payment.record.reference]);
  if (active.rowCount) throw new PhisPaymentError("active_attempt_exists");
  const pricing = payment.record.pricing;
  if (pricing.tax === "stated" && pricing.taxes.calculationId !== null) {
    // One calculation is recorded once, at the capture of the one payment that may still capture it.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["payment-tax-calculation", payment.siteId, pricing.taxes.calculationId])]);
    const carried = await db.query(`SELECT p.id FROM phis.payments p WHERE p.site_id = $1 AND p.record->'pricing'->>'tax' = 'stated'
      AND p.record->'pricing'->'taxes'->>'calculationId' = $2 AND (p.record->>'status' NOT IN ('failed','expired','canceled') OR ${PAYMENT_RECONCILIATION_SQL("p")}) LIMIT 1`,
    [payment.siteId, pricing.taxes.calculationId]);
    if (carried.rowCount) throw new PhisPaymentError("active_attempt_exists", "Another payment that may still be captured states this calculation.");
  }
  await db.query(`INSERT INTO phis.payments (id, site_id, consumer_addon_id, profile_key, provider_key, merchant_identity,
    profile_revision, currency_exponent, method_features, record, document_subject, document_label)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12)`,
    [payment.record.id, payment.siteId, payment.consumerAddonId, payment.record.profileKey, payment.providerKey,
      payment.merchantIdentity, payment.profileRevision, payment.currencyExponent, JSON.stringify(payment.features), JSON.stringify(payment.record),
      payment.documentSubject, payment.documentLabel]);
}

export async function insertPhisPaymentOperation(db: Db, scope: PhisPaymentScope, key: string, operation: PhisNewPaymentOperation) {
  await db.query(`INSERT INTO phis.payment_operations (id, payment_id, site_id, consumer_addon_id, action, idempotency_key, request, command, record)
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)`,
    [operation.record.id, operation.record.paymentId, scope.siteId, scope.consumerAddonId, operation.record.action, key,
      JSON.stringify(operation.request), JSON.stringify(operation.command), JSON.stringify(operation.record)]);
}
export async function writePhisPaymentOperation(db: Db, operation: PhisStoredPaymentOperation) {
  await db.query("UPDATE phis.payment_operations SET record = $2::jsonb WHERE id = $1", [operation.record.id, JSON.stringify(operation.record)]);
}
export async function writePhisPaymentRefund(db: Db, refund: PhisStoredPaymentRefund) {
  const { idempotencyKey: _fromOperation, recorded, ...record } = refund.record;
  // What was recorded is written once; the values stand in every insert so that the row's check holds.
  await db.query(`INSERT INTO phis.payment_refunds (id, payment_id, operation_id, remote_reference, binding, record,
      recorded_paid_at, recorded_note, recorded_by_subject_id)
    VALUES ($1, $2::uuid, $3, $4, $5::jsonb, $6::jsonb, $7::timestamptz, $8,
      (SELECT s.id FROM phis.entitlement_subjects s JOIN phis.payments p ON p.site_id = s.site_id WHERE p.id = $2::uuid AND s.reference = $9))
    ON CONFLICT (id) DO UPDATE SET
      remote_reference = EXCLUDED.remote_reference, binding = EXCLUDED.binding, record = EXCLUDED.record`,
    [refund.record.id, refund.record.paymentId, refund.operationId, refund.binding?.reference ?? null,
      JSON.stringify(refund.binding), JSON.stringify(record), recorded?.paidAt ?? null, recorded?.note ?? null, recorded?.recordedBy ?? null]);
}

/** Called under the payment lock. A lease protects ordering; it never authorizes an external replay. */
export async function claimPhisPayment(db: Db, payment: PhisStoredPayment): Promise<boolean> {
  const result = await db.query<{ generation: number; lease_token: string; lease_until: Date }>(`UPDATE phis.payments
    SET generation = generation + 1, lease_token = $2, lease_until = NOW() + make_interval(secs => $3)
    WHERE id = $1 AND (lease_until IS NULL OR lease_until <= NOW()) RETURNING generation, lease_token, lease_until`,
    [payment.record.id, randomUUID(), PHIS_PAYMENT_LEASE_SECONDS]);
  const row = result.rows[0];
  if (!row) return false;
  payment.generation = Number(row.generation); payment.leaseToken = row.lease_token; payment.leaseUntil = row.lease_until;
  return true;
}

/**
 * A verified notification met a payment another call holds: remember the knock on the payment. Called under the
 * payment lock, after `claimPhisPayment` found it held. The knock names the generation of the lease it met, so
 * "the holder that was told" is the one whose claim is no newer; any later claim started after the knock.
 */
export async function rememberPhisPaymentNotification(db: Db, payment: PhisStoredPayment): Promise<boolean> {
  const result = await db.query(`UPDATE phis.payments SET notified_generation = generation
    WHERE id = $1 AND lease_until > NOW()`, [payment.record.id]);
  return (result.rowCount ?? 0) > 0;
}

/** Called under the payment lock by a reconciliation that observed after the knock: its claim is newer than it. */
export async function settlePhisPaymentNotification(db: Db, paymentId: string, claimedGeneration: number) {
  await db.query("UPDATE phis.payments SET notified_generation = NULL WHERE id = $1 AND notified_generation < $2", [paymentId, claimedGeneration]);
}

/**
 * Writes the record and owes `payment.changed` where `event` is given. It lets go of the lease, as a command or
 * an observation does when it is done -- except `keepLease`: a fact Core adds beside whoever holds the payment
 * (the tax recorded at capture), written under the row lock without taking or ending anybody's claim.
 */
export async function writePhisPayment(db: Db, payment: PhisStoredPayment, event: { operationId: string | null; refundId: string | null } | null,
  options: { keepLease?: boolean } = {}) {
  await db.query(`UPDATE phis.payments SET record = $2::jsonb, binding = $3::jsonb, dispute = $4, updated_at = NOW()
      ${options.keepLease ? "" : ", lease_token = NULL, lease_until = NULL"} WHERE id = $1`,
    [payment.record.id, JSON.stringify(payment.record), JSON.stringify(payment.binding), payment.dispute]);
  if (event) {
    const facts = JSON.stringify({ paymentId: payment.record.id, reference: payment.record.reference,
      version: payment.record.version, operationId: event.operationId, refundId: event.refundId });
    await db.query(`INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payment_id, payload)
      VALUES ($1, $2, 'payment.changed', 'payment', $3, $4::jsonb)`,
      [payment.siteId, payment.consumerAddonId, payment.record.id, facts]);
    /*
     * The same facts to every Add-on observing the payment's profile (`PhisPaymentProfileDraft.observers`),
     * enabled and ready on the Site, as the entitlement listeners are narrowed; the consumer is never told
     * twice. Subscription facts are not written here and reach the consumer alone.
     */
    await db.query(`INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payment_id, payload)
      SELECT $1, installed.addon_id, 'payment.changed', 'payment', $3, $4::jsonb
      FROM phis.payment_profiles p
      CROSS JOIN LATERAL jsonb_array_elements(p.draft->'observers') o
      JOIN phis.site_server_addons installed ON installed.site_id = p.site_id AND installed.addon_id = o->>'observerAddonId'
        AND ${phisAddonReadyOnSiteSql("installed")}
      WHERE p.site_id = $1 AND p.key = $5 AND installed.addon_id <> $2
      ORDER BY installed.addon_id`,
      [payment.siteId, payment.consumerAddonId, payment.record.id, facts, payment.record.profileKey]);
  }
}

export async function claimPhisPaymentReceipt(pool: Pool, payment: PhisStoredPayment, deliveryId: string): Promise<PhisPaymentReceipt | "duplicate" | "busy"> {
  return withPoolTransaction(pool, async db => {
    const token = randomUUID();
    const result = await db.query(`INSERT INTO phis.payment_notification_receipts (site_id, profile_key, delivery_id, payment_id, claim_token, claim_until)
      VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(secs => $6))
      ON CONFLICT (site_id, profile_key, delivery_id) DO UPDATE SET claim_token = EXCLUDED.claim_token, claim_until = EXCLUDED.claim_until
      WHERE NOT phis.payment_notification_receipts.processed AND phis.payment_notification_receipts.claim_until <= NOW()
        AND phis.payment_notification_receipts.payment_id = EXCLUDED.payment_id RETURNING delivery_id`,
      [payment.siteId, payment.record.profileKey, deliveryId, payment.record.id, token, PHIS_PAYMENT_LEASE_SECONDS]);
    if (result.rowCount) return { profileKey: payment.record.profileKey, deliveryId, token };
    const receipt = await db.query<{ processed: boolean; payment_id: string }>(`SELECT processed, payment_id FROM phis.payment_notification_receipts
      WHERE site_id = $1 AND profile_key = $2 AND delivery_id = $3`, [payment.siteId, payment.record.profileKey, deliveryId]);
    return receipt.rows[0]?.processed && receipt.rows[0].payment_id === payment.record.id ? "duplicate" : "busy";
  });
}

export async function finishPhisPaymentReceipt(db: Db, siteId: number, receipt: PhisPaymentReceipt) {
  const result = await db.query(`UPDATE phis.payment_notification_receipts SET processed = TRUE, processed_at = NOW()
    WHERE site_id = $1 AND profile_key = $2 AND delivery_id = $3 AND claim_token = $4 AND NOT processed AND claim_until > NOW()`,
    [siteId, receipt.profileKey, receipt.deliveryId, receipt.token]);
  if (!result.rowCount) throw new PhisPaymentError("provider_unavailable");
}

export async function releasePhisPaymentReceipt(db: Db, siteId: number, receipt: PhisPaymentReceipt) {
  await db.query(`UPDATE phis.payment_notification_receipts SET claim_until = NOW() WHERE site_id = $1 AND profile_key = $2
    AND delivery_id = $3 AND claim_token = $4 AND NOT processed`, [siteId, receipt.profileKey, receipt.deliveryId, receipt.token]);
}

type StoredMethodRow = {
  site_id: number; consumer_addon_id: string; method_features: PhisStoredPaymentMethod["features"];
  binding: PhisStoredPaymentMethod["binding"]; record: PhisStoredPaymentMethod["record"];
};
function storedMethodFromRow(row: StoredMethodRow): PhisStoredPaymentMethod {
  return { siteId: row.site_id, consumerAddonId: row.consumer_addon_id, features: row.method_features, binding: row.binding, record: row.record };
}

export async function insertPhisPaymentStoredMethod(db: Db, method: PhisStoredPaymentMethod, setupKey: string | null = null) {
  await db.query(`INSERT INTO phis.payment_stored_methods (id, site_id, consumer_addon_id, profile_key, payer_reference, method_features, binding, record, setup_key)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9)`,
    [method.record.id, method.siteId, method.consumerAddonId, method.record.profileKey, method.record.payerReference,
      JSON.stringify(method.features), JSON.stringify(method.binding), JSON.stringify(method.record), setupKey]);
}

/**
 * The stored method a set-up without payment made under this key, with the hosted page it was answered
 * with. Also serializes a first request, before there is a row to find.
 */
export async function findPhisPaymentStoredMethodSetup(db: Db, scope: PhisPaymentScope, key: string): Promise<{ method: PhisStoredPaymentMethod; checkout: unknown } | null> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["payment-method-setup", scope.siteId, scope.consumerAddonId, key])]);
  const { rows } = await db.query<StoredMethodRow & { setup_checkout: unknown }>(`SELECT * FROM phis.payment_stored_methods
    WHERE site_id = $1 AND consumer_addon_id = $2 AND setup_key = $3`, [scope.siteId, scope.consumerAddonId, key]);
  return rows[0] ? { method: storedMethodFromRow(rows[0]), checkout: rows[0].setup_checkout } : null;
}

export async function writePhisPaymentStoredMethodSetupCheckout(db: Db, id: string, checkout: unknown) {
  await db.query("UPDATE phis.payment_stored_methods SET setup_checkout = $2::jsonb WHERE id = $1", [id, JSON.stringify(checkout)]);
}

export async function readPhisPaymentStoredMethod(db: Db, siteId: number, id: string, consumerAddonId: string | null = null, lock = false): Promise<PhisStoredPaymentMethod | null> {
  const { rows } = await db.query<StoredMethodRow>(`SELECT * FROM phis.payment_stored_methods WHERE site_id = $1 AND id = $2::uuid
    AND ($3::text IS NULL OR consumer_addon_id = $3) ${lock ? "FOR UPDATE" : ""}`, [siteId, phisUuidParam(id), consumerAddonId]);
  return rows[0] ? storedMethodFromRow(rows[0]) : null;
}

export async function listPhisPaymentStoredMethods(db: Db, scope: PhisPaymentScope, profileKey: string, payerReference: string): Promise<PhisStoredPaymentMethod[]> {
  return (await db.query<StoredMethodRow>(`SELECT * FROM phis.payment_stored_methods
    WHERE site_id = $1 AND consumer_addon_id = $2 AND profile_key = $3 AND payer_reference = $4 ORDER BY created_at DESC, id`,
    [scope.siteId, scope.consumerAddonId, profileKey, payerReference])).rows.map(storedMethodFromRow);
}

/** Every record the reference names: one means stored twice is two records with one reference. */
export async function findPhisPaymentStoredMethodsForNotification(db: Db, siteId: number, profileKey: string, reference: string): Promise<PhisStoredPaymentMethod[]> {
  const { rows } = await db.query<StoredMethodRow>(`SELECT * FROM phis.payment_stored_methods WHERE site_id = $1 AND profile_key = $2
    AND (id = $4::uuid OR binding->>'reference' = $3) ORDER BY created_at, id LIMIT 20`, [siteId, profileKey, reference, phisUuidParam(reference)]);
  return rows.map(storedMethodFromRow);
}

export async function writePhisPaymentStoredMethod(db: Db, method: PhisStoredPaymentMethod) {
  await db.query("UPDATE phis.payment_stored_methods SET record = $2::jsonb, binding = $3::jsonb, updated_at = NOW() WHERE id = $1",
    [method.record.id, JSON.stringify(method.record), JSON.stringify(method.binding)]);
}

/**
 * Where a Provider keeps one stored method per payer, a new one has replaced the others there already.
 * The records follow: every other active method of the same payer, profile and method ends as revoked.
 */
export async function revokeSupersededPhisPaymentStoredMethods(db: Db, method: PhisStoredPaymentMethod): Promise<string[]> {
  return (await db.query<{ id: string }>(`UPDATE phis.payment_stored_methods
    SET record = record || jsonb_build_object('status', 'revoked', 'version', (record->>'version')::int + 1), updated_at = NOW()
    WHERE site_id = $1 AND consumer_addon_id = $2 AND profile_key = $3 AND payer_reference = $4 AND id <> $5
      AND record->>'status' = 'active' AND (record->>'methodKey') IS NOT DISTINCT FROM $6 RETURNING id`,
    [method.siteId, method.consumerAddonId, method.record.profileKey, method.record.payerReference, method.record.id, method.record.methodKey])).rows.map(row => row.id);
}

export async function listPhisPaymentRecoveryCandidates(db: Db, limit: number) {
  return (await db.query<{ id: string; site_id: number; key: string; consumer_addon_id: string }>(`SELECT p.id, p.site_id, s.key, p.consumer_addon_id
    FROM phis.payments p JOIN phis.sites s ON s.id = p.site_id
    WHERE ${PAYMENT_RECONCILIATION_SQL("p")}
      -- A notification that met a held payment and was not yet followed by an observation of its own.
      OR (p.notified_generation IS NOT NULL AND p.binding IS NOT NULL) OR EXISTS (
      SELECT 1 FROM phis.payment_operations o WHERE o.payment_id = p.id AND o.record->>'state' IN ('reserved','pending','indeterminate'))
    ORDER BY p.updated_at, p.id LIMIT $1`, [limit])).rows;
}
