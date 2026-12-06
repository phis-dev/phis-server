import type { Pool, PoolClient } from "pg";
import { PhisTaxRateFlag, type PhisTaxProviderFeatures, type PhisTaxRatePreset } from "@phis/contracts/taxes";
import {
  closePhisTaxRate, countPhisTaxTransactionsOnRate, decidePhisTaxRateChange, findPendingPhisTaxRateChange, insertPhisTaxRate, insertPhisTaxRateChange,
  insertPhisTaxRegistration, endPhisTaxRegistration, listPhisTaxRates, listPhisTaxRegistrations, lockPhisTaxRatesProfile, readPhisTaxProfile, readPhisTaxRate,
  readPhisTaxRateChange, readPhisTaxSite, recordPhisTaxProfileFeatures,
} from "../../db/taxes.mts";
import { withPoolTransaction } from "../db-transaction.ts";
import { PHIS_PAYMENT_TAX_CATEGORIES } from "../constants/payments.ts";
import { PHIS_TAX_PRINTED_ID_LENGTH, PHIS_TAX_RATES_CALCULATION_SECONDS, PHIS_TAX_REGISTRATION_KINDS } from "../constants/taxes.ts";
import { parsePhisTaxRate } from "./arithmetic.ts";
import type { PhisTaxRateRow } from "./calculation.ts";
import {
  PhisTaxError, addPhisTaxDays, isPhisTaxJurisdiction, phisTaxDateIn, requirePhisTaxDate, validatePhisTaxRateRow, type PhisTaxRateRowDraft,
} from "./validation.ts";
import type { PhisTaxActor, PhisTaxProfile, PhisTaxRateChange, PhisTaxRegistration } from "./types.ts";

/**
 * A rates profile's table (TAXES.md section 6): rows, registrations and the change log. Every change of a row
 * is a change-log entry -- proposed by a person or a rate source, confirmed or rejected by a person -- and a
 * row is never edited: a change closes it the day before and opens another. Shared by the operator's CLI,
 * the sync job and, once approved, the Accounting routes.
 */

type Db = Pick<PoolClient, "query">;

async function ratesProfile(db: Db, siteId: number, profileKey: string): Promise<PhisTaxProfile> {
  const profile = await readPhisTaxProfile(db, siteId, profileKey);
  if (!profile) throw new PhisTaxError("not_found", `No tax profile ${profileKey}.`);
  if (profile.providerAddonId !== null) throw new PhisTaxError("invalid_state", "Only a profile of Core's rates engine has a rate table; a tax service keeps its own.");
  if (profile.retired) throw new PhisTaxError("invalid_state", "The profile is retired; its table is kept as it was.");
  return profile;
}

/** Whether the registrations of a jurisdiction cover every day of `[from, to]` (`to` `null`: open). */
export function phisTaxRegistrationsCover(registrations: readonly PhisTaxRegistration[], jurisdiction: string, from: string, to: string | null): boolean {
  const own = registrations.filter(entry => entry.jurisdiction === jurisdiction).sort((a, b) => a.activeFrom.localeCompare(b.activeFrom));
  let day = from;
  for (const entry of own) {
    if (entry.activeFrom > day) return false;
    if (entry.expiresAt === null) return true;
    if (entry.expiresAt >= day) day = addPhisTaxDays(entry.expiresAt, 1);
    if (to !== null && day > to) return true;
  }
  return false;
}

/**
 * What a rates profile records as its features: both bases; every category where a row names `*`, else the
 * categories its rows name; reverse charge where a row is eligible; its registrations; a region required for
 * the countries that have regional rows; 90 days of validity and no limit of partial reversals. Read from the
 * rows still open on `today`.
 */
export function phisTaxRatesFeatures(rows: readonly PhisTaxRateRow[], registrations: readonly PhisTaxRegistration[], today: string): PhisTaxProviderFeatures {
  const open = rows.filter(row => row.validTo === null || row.validTo >= today);
  const categories = open.some(row => row.category === "*") ? [...PHIS_PAYMENT_TAX_CATEGORIES]
    : PHIS_PAYMENT_TAX_CATEGORIES.filter(category => open.some(row => row.category === category));
  const regional = [...new Set(open.filter(row => row.region !== null).map(row => row.country))].sort();
  return {
    bases: ["final", "net"],
    categories: categories.length ? categories : [...PHIS_PAYMENT_TAX_CATEGORIES],
    businessTaxIds: open.some(row => (row.flags & PhisTaxRateFlag.ReverseChargeEligible) !== 0) ? ["charge", "reverse-charge"] : ["charge"],
    registrations: registrations.map(entry => ({ jurisdiction: entry.jurisdiction, kind: entry.kind, activeFrom: entry.activeFrom, expiresAt: entry.expiresAt })),
    location: [...regional.map(country => ({ country, requires: ["region" as const] })), { country: "*", requires: [] }],
    calculationSeconds: PHIS_TAX_RATES_CALCULATION_SECONDS,
    maxPartialReversals: null,
    flags: 0,
  };
}

async function today(db: Db, siteId: number) {
  const site = await readPhisTaxSite(db, siteId);
  if (!site) throw new PhisTaxError("not_found", "No such Site.");
  return { date: phisTaxDateIn(new Date(), site.timeZone), timeZone: site.timeZone };
}

/** Rewrites a rates profile's features from its table, as section 7.6 asks whenever rows or registrations change. */
export async function recordPhisTaxRatesFeatures(db: Db, profile: PhisTaxProfile) {
  const { date } = await today(db, profile.siteId);
  const rows = await listPhisTaxRates(db, profile.siteId, profile.key, null);
  const registrations = await listPhisTaxRegistrations(db, profile.siteId, profile.key);
  return recordPhisTaxProfileFeatures(db, profile, null, phisTaxRatesFeatures(rows, registrations, date));
}

function sameKey(a: Pick<PhisTaxRateRow, "country" | "region" | "category">, b: Pick<PhisTaxRateRow, "country" | "region" | "category">) {
  return a.country === b.country && a.region === b.region && a.category === b.category;
}

/** Refuses a row that would overlap another row of the same country, region and category, or tax without a registration. */
async function admitRow(db: Db, profile: PhisTaxProfile, row: PhisTaxRateRowDraft, from: string, to: string | null, ignore: string | null) {
  const rows = await listPhisTaxRates(db, profile.siteId, profile.key, null);
  const clash = rows.find(other => other.id !== ignore && sameKey(other, row) && (to === null || other.validFrom <= to) && (other.validTo === null || other.validTo >= from));
  if (clash) throw new PhisTaxError("invalid_state", `Row ${clash.id} of ${row.country}/${row.region ?? "-"}/${row.category} already applies from ${clash.validFrom}${clash.validTo ? ` to ${clash.validTo}` : ""}.`);
  if (row.taxability === "taxable") {
    const registrations = await listPhisTaxRegistrations(db, profile.siteId, profile.key);
    if (!phisTaxRegistrationsCover(registrations, row.jurisdiction, from, to)) {
      throw new PhisTaxError("invalid_state", `A taxable row needs a registration of ${row.jurisdiction} on its dates (phis tax registrations add).`);
    }
  }
}

export type PhisTaxRateChangeRequest =
  | { kind: "open"; row: unknown; validFrom: string; validTo?: string | null }
  | { kind: "replace"; rateId: string; validFrom: string; changes: Partial<Pick<PhisTaxRateRowDraft, "taxability" | "rate" | "jurisdiction" | "label" | "flags">> }
  | { kind: "close"; rateId: string; validTo: string };

/**
 * Writes a proposal in the open transaction. `open` states a whole row; `replace` the fields that change
 * from a date (the row's country, region and category stay); `close` the last day. A newer proposal for a row
 * supersedes the one pending for it. Nothing of the table changes until a person confirms.
 */
export async function proposePhisTaxRateChangeIn(db: Db, siteId: number, profileKey: string, request: PhisTaxRateChangeRequest,
  proposer: Parameters<typeof insertPhisTaxRateChange>[2]["proposer"]): Promise<PhisTaxRateChange> {
  await lockPhisTaxRatesProfile(db, siteId, profileKey);
  await ratesProfile(db, siteId, profileKey);
  if (request.kind === "open") {
    const row = validatePhisTaxRateRow(request.row);
    const from = requirePhisTaxDate(request.validFrom, "validFrom");
    if (request.validTo != null && requirePhisTaxDate(request.validTo, "validTo") < from) throw new PhisTaxError("invalid_input", "validTo is on or after validFrom.");
    return insertPhisTaxRateChange(db, siteId, { profileKey, kind: "open", rateId: null, proposal: { ...row, ...(request.validTo ? { validTo: request.validTo } : {}) } as PhisTaxRateRowDraft,
      effectiveOn: from, proposer });
  }
  const current = await readPhisTaxRate(db, siteId, request.rateId);
  if (!current || current.profileKey !== profileKey) throw new PhisTaxError("not_found", "No such row in this profile.");
  let proposal: PhisTaxRateRowDraft | null = null;
  let effectiveOn: string;
  if (request.kind === "replace") {
    effectiveOn = requirePhisTaxDate(request.validFrom, "validFrom");
    if (effectiveOn <= current.validFrom || (current.validTo !== null && current.validTo < effectiveOn)) {
      throw new PhisTaxError("invalid_state", `A replacement starts after the row's first day (${current.validFrom}) and while it applies.`);
    }
    const { id: _id, validFrom: _from, validTo: _to, checkedAt: _checked, rateMilli: _milli, silentSince: _silent, profileKey: _profile, ...fields } = current;
    proposal = validatePhisTaxRateRow({ ...fields, ...request.changes });
  } else {
    effectiveOn = requirePhisTaxDate(request.validTo, "validTo");
    if (effectiveOn < current.validFrom || (current.validTo !== null && current.validTo <= effectiveOn)) {
      throw new PhisTaxError("invalid_state", "A row is closed on or after its first day and before the end it has.");
    }
  }
  const pending = await findPendingPhisTaxRateChange(db, current.id);
  if (pending) await decidePhisTaxRateChange(db, pending.id, { state: "superseded", decider: null, reason: "A newer proposal for the row.", openedRateId: null });
  return insertPhisTaxRateChange(db, siteId, { profileKey, kind: request.kind, rateId: current.id, proposal, effectiveOn, proposer });
}

export async function proposePhisTaxRateChange(pool: Pool, siteId: number, profileKey: string, request: PhisTaxRateChangeRequest, proposer: PhisTaxActor) {
  return withPoolTransaction(pool, db => proposePhisTaxRateChangeIn(db, siteId, profileKey, request, proposer));
}

/**
 * Confirms a proposal, optionally on another date than proposed, and applies it: `open` writes the row,
 * `replace` closes the old row the day before and opens the new one, `close` ends the row. A change that lies
 * in the past answers how many sales were recorded with the old row since: correcting them is the
 * accountant's decision, never Core's.
 */
export async function confirmPhisTaxRateChangeIn(db: Db, siteId: number, changeId: string, decider: PhisTaxActor, effectiveOn?: string | null) {
  const found = await readPhisTaxRateChange(db, siteId, changeId);
  if (!found) throw new PhisTaxError("not_found", "No such change.");
  await lockPhisTaxRatesProfile(db, siteId, found.profileKey);
  const change = (await readPhisTaxRateChange(db, siteId, changeId, true))!;
  if (change.state !== "proposed") throw new PhisTaxError("invalid_state", `The change is ${change.state}.`);
  const profile = await ratesProfile(db, siteId, change.profileKey);
  const date = effectiveOn == null ? change.effectiveOn : requirePhisTaxDate(effectiveOn, "date");
  const { date: now } = await today(db, siteId);
  let opened: string | null = null;
  let recordedSince = 0;
  if (change.kind === "open") {
    const { validTo, ...row } = change.proposal as PhisTaxRateRowDraft & { validTo?: string };
    const to = validTo ?? null;
    if (to !== null && to < date) throw new PhisTaxError("invalid_input", "The row would end before it starts.");
    await admitRow(db, profile, row, date, to, null);
    opened = await insertPhisTaxRate(db, siteId, profile.key, { ...row, rateMilli: parsePhisTaxRate(row.rate)!, validFrom: date, validTo: to });
  } else {
    const current = await readPhisTaxRate(db, siteId, change.rateId!);
    if (!current) throw new PhisTaxError("not_found", "The row is gone.");
    if (change.kind === "replace") {
      if (date <= current.validFrom || (current.validTo !== null && current.validTo < date)) throw new PhisTaxError("invalid_state", "The row no longer applies on that date.");
      const row = change.proposal as PhisTaxRateRowDraft;
      await admitRow(db, profile, row, date, current.validTo, current.id);
      await closePhisTaxRate(db, current.id, addPhisTaxDays(date, -1));
      opened = await insertPhisTaxRate(db, siteId, profile.key, { ...row, rateMilli: parsePhisTaxRate(row.rate)!, validFrom: date, validTo: current.validTo });
      if (date <= now) recordedSince = await countPhisTaxTransactionsOnRate(db, current.id, date);
    } else {
      if (date < current.validFrom || (current.validTo !== null && current.validTo <= date)) throw new PhisTaxError("invalid_state", "The row cannot be closed on that date.");
      await closePhisTaxRate(db, current.id, date);
      if (date < now) recordedSince = await countPhisTaxTransactionsOnRate(db, current.id, addPhisTaxDays(date, 1));
    }
  }
  await decidePhisTaxRateChange(db, change.id, { state: "confirmed", decider, reason: null, openedRateId: opened, effectiveOn: date });
  await recordPhisTaxRatesFeatures(db, (await readPhisTaxProfile(db, siteId, profile.key))!);
  return { change: (await readPhisTaxRateChange(db, siteId, change.id))!, openedRateId: opened, recordedSince };
}

export async function confirmPhisTaxRateChange(pool: Pool, siteId: number, changeId: string, decider: PhisTaxActor, effectiveOn?: string | null) {
  return withPoolTransaction(pool, db => confirmPhisTaxRateChangeIn(db, siteId, changeId, decider, effectiveOn));
}

export async function rejectPhisTaxRateChange(pool: Pool, siteId: number, changeId: string, decider: PhisTaxActor, reason: string) {
  if (typeof reason !== "string" || reason.trim() === "" || reason.length > 500) throw new PhisTaxError("invalid_input", "A rejection says why, in at most 500 characters.");
  return withPoolTransaction(pool, async db => {
    const change = await readPhisTaxRateChange(db, siteId, changeId, true);
    if (!change) throw new PhisTaxError("not_found", "No such change.");
    if (change.state !== "proposed") throw new PhisTaxError("invalid_state", `The change is ${change.state}.`);
    await decidePhisTaxRateChange(db, change.id, { state: "rejected", decider, reason: reason.trim(), openedRateId: null });
    return (await readPhisTaxRateChange(db, siteId, change.id))!;
  });
}

/**
 * Imports a preset a source handed over into a rates profile, the person's act: each row an `open` change
 * proposed and confirmed by the importing person in one transaction, all or none. `from` replaces the rows'
 * dates (absent: each row's own); `sourced` marks them to follow the Site's rate sources. From then on the
 * rows are the operator's; Core never updates them from the preset.
 */
export async function importPhisTaxPreset(pool: Pool, siteId: number, profileKey: string, preset: PhisTaxRatePreset, options: {
  sourceKey: string; from: string | null; sourced: boolean; actor: PhisTaxActor;
}) {
  return withPoolTransaction(pool, async db => {
    const rows = [];
    for (const row of preset.rows) {
      const { validFrom, ...fields } = row;
      const change = await proposePhisTaxRateChangeIn(db, siteId, profileKey, {
        kind: "open", validFrom: options.from ?? validFrom, row: { ...fields, flags: fields.flags | (options.sourced ? PhisTaxRateFlag.Sourced : 0) },
      }, options.actor);
      rows.push(await confirmPhisTaxRateChangeIn(db, siteId, change.id, options.actor));
    }
    return { preset: { source: options.sourceKey, key: preset.key, asOf: preset.asOf }, rows: rows.map(entry => entry.openedRateId) };
  });
}

/** Adds registrations of a rates profile, one per jurisdiction named, and records its features again. */
export async function addPhisTaxRegistrations(pool: Pool, siteId: number, profileKey: string, input: {
  jurisdictions: readonly string[]; kind: string; taxId: string | null; activeFrom: string; expiresAt: string | null;
}) {
  if (input.jurisdictions.length === 0 || input.jurisdictions.length > 60 || input.jurisdictions.some(entry => !isPhisTaxJurisdiction(entry))) {
    throw new PhisTaxError("invalid_input", "Name 1 to 60 jurisdictions (DE, US-CA).");
  }
  if (!(PHIS_TAX_REGISTRATION_KINDS as readonly string[]).includes(input.kind)) throw new PhisTaxError("invalid_input", `kind is one of ${PHIS_TAX_REGISTRATION_KINDS.join(", ")}.`);
  if (input.taxId !== null && (input.taxId.trim() === "" || input.taxId.length > PHIS_TAX_PRINTED_ID_LENGTH)) {
    throw new PhisTaxError("invalid_input", `The tax id as printed has at most ${PHIS_TAX_PRINTED_ID_LENGTH} characters.`);
  }
  const from = requirePhisTaxDate(input.activeFrom, "from");
  if (input.expiresAt !== null && requirePhisTaxDate(input.expiresAt, "to") < from) throw new PhisTaxError("invalid_input", "A registration ends on or after it starts.");
  return withPoolTransaction(pool, async db => {
    await lockPhisTaxRatesProfile(db, siteId, profileKey);
    const profile = await ratesProfile(db, siteId, profileKey);
    const ids = [];
    for (const jurisdiction of input.jurisdictions) {
      ids.push(await insertPhisTaxRegistration(db, siteId, profileKey, { jurisdiction, kind: input.kind as PhisTaxRegistration["kind"], taxId: input.taxId, activeFrom: from, expiresAt: input.expiresAt }));
    }
    await recordPhisTaxRatesFeatures(db, (await readPhisTaxProfile(db, siteId, profile.key))!);
    return ids;
  });
}

/** Ends a registration on a date; refused where a taxable row of its jurisdiction would be left without one. */
export async function endPhisTaxRegistrationOf(pool: Pool, siteId: number, profileKey: string, id: string, expiresAt: string) {
  const to = requirePhisTaxDate(expiresAt, "to");
  return withPoolTransaction(pool, async db => {
    await lockPhisTaxRatesProfile(db, siteId, profileKey);
    const profile = await ratesProfile(db, siteId, profileKey);
    const registrations = await listPhisTaxRegistrations(db, siteId, profileKey);
    const target = registrations.find(entry => entry.id === id);
    if (!target) throw new PhisTaxError("not_found", "No such registration.");
    const after = registrations.map(entry => (entry.id === id ? { ...entry, expiresAt: to } : entry));
    for (const row of await listPhisTaxRates(db, siteId, profileKey, null)) {
      if (row.taxability !== "taxable" || row.jurisdiction !== target.jurisdiction) continue;
      if (!phisTaxRegistrationsCover(after, row.jurisdiction, row.validFrom, row.validTo)) {
        throw new PhisTaxError("invalid_state", `Taxable row ${row.id} of ${row.jurisdiction} applies past ${to}; close it first.`);
      }
    }
    if (!await endPhisTaxRegistration(db, siteId, profileKey, id, to)) throw new PhisTaxError("invalid_input", "A registration ends on or after it starts.");
    await recordPhisTaxRatesFeatures(db, (await readPhisTaxProfile(db, siteId, profile.key))!);
  });
}
