import type { PoolClient } from "pg";
import type { PhisPaymentProviderBinding } from "@phis/contracts/payments";
import type { PhisTaxCalculation, PhisTaxIdCheck, PhisTaxTransaction } from "@phis/contracts/taxes";
import { phisTaxLineRateMilli } from "../lib/taxes/calculation.ts";
import { PhisTaxError } from "../lib/taxes/validation.ts";
import type { PhisStoredTaxCalculation, PhisStoredTaxOperation, PhisStoredTaxTransaction, PhisTaxScope } from "../lib/taxes/types.ts";
import { phisUuidParam } from "./uuid-param.mts";
import { isPhiPgError } from "../lib/helpers/pg-error.ts";

/**
 * The ledger of `taxes:v1` (TAXES.md section 10): tax id checks, calculations, the recorded transactions with
 * their lines, and the durable `record`, `reverse` and `reinstate` operations. Every read a consumer reaches is bound to
 * its Site and consumer; the Accounting reads (journal, report) are the Site's.
 */

type Db = Pick<PoolClient, "query">;

/* Tax id checks */

type CheckRow = { id: string; type: PhisTaxIdCheck["type"]; value: string; country: string; level: PhisTaxIdCheck["level"]; result: PhisTaxIdCheck["result"];
  registry: PhisTaxIdCheck["registry"]; checked_at: Date };
const checkFromRow = (row: CheckRow): { id: string; check: PhisTaxIdCheck } => ({ id: row.id,
  check: { type: row.type, value: row.value, country: row.country, level: row.level, result: row.result, checkedAt: row.checked_at.toISOString(), registry: row.registry } });

/** A check of the same value at the same level, younger than `seconds`. */
export async function findReusablePhisTaxIdCheck(db: Db, siteId: number, key: Pick<PhisTaxIdCheck, "type" | "value" | "country" | "level">, seconds: number) {
  const { rows } = await db.query<CheckRow>(`SELECT * FROM phis.tax_id_checks WHERE site_id = $1 AND type = $2 AND value = $3 AND country = $4 AND level = $5
    AND checked_at > NOW() - $6::int * INTERVAL '1 second' ORDER BY checked_at DESC LIMIT 1`, [siteId, key.type, key.value, key.country, key.level, seconds]);
  return rows[0] ? checkFromRow(rows[0]) : null;
}

export async function insertPhisTaxIdCheck(db: Db, siteId: number, id: string, check: PhisTaxIdCheck) {
  await db.query(`INSERT INTO phis.tax_id_checks (id, site_id, type, value, country, level, result, registry, checked_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::timestamptz)`,
  [id, siteId, check.type, check.value, check.country, check.level, check.result, check.registry ? JSON.stringify(check.registry) : null, check.checkedAt]);
}

/* Calculations */

type CalculationRow = {
  site_id: number; consumer_addon_id: string; profile_revision: number; fingerprint: string; request: PhisStoredTaxCalculation["request"]; record: PhisTaxCalculation;
  binding: PhisPaymentProviderBinding | null; engine: { rateIds: (string | null)[] } | null; tax_id_check_id: string | null; evidence: { ipCountry: string | null }; created_at: Date;
};
function calculationFromRow(row: CalculationRow): PhisStoredTaxCalculation {
  return { siteId: row.site_id, consumerAddonId: row.consumer_addon_id, profileRevision: row.profile_revision, fingerprint: row.fingerprint, request: row.request,
    record: row.record, binding: row.binding, rateIds: row.engine?.rateIds ?? null, taxIdCheckId: row.tax_id_check_id, evidence: row.evidence,
    createdAt: row.created_at.toISOString() };
}

/**
 * A calculation of the same canonical input (its `reference` aside) by the same consumer and profile at the same
 * profile revision, younger than `seconds` and still recordable: what `calculate` answers again, or copies under
 * another reference, without asking the engine. One made under `reference` comes first. `tableAt` is a rates
 * profile's: only a calculation made from the table as it is now (the features recorded at that instant, which
 * every confirmed change and every registration change records again) is taken; `null` for a tax service.
 */
export async function findReusablePhisTaxCalculation(db: Db, scope: PhisTaxScope, profileKey: string, profileRevision: number, fingerprint: string, seconds: number,
  reference: string, tableAt: string | null) {
  const { rows } = await db.query<CalculationRow>(`SELECT * FROM phis.tax_calculations WHERE site_id = $1 AND consumer_addon_id = $2 AND profile_key = $3
      AND fingerprint = $4 AND profile_revision = $5 AND created_at > NOW() - $6::int * INTERVAL '1 second' AND expires_at > NOW() + INTERVAL '1 hour'
      AND ($8::text IS NULL OR engine->>'tableAt' = $8)
    ORDER BY (record->>'reference' = $7) DESC, created_at DESC LIMIT 1`,
  [scope.siteId, scope.consumerAddonId, profileKey, fingerprint, profileRevision, seconds, reference, tableAt]);
  return rows[0] ? calculationFromRow(rows[0]) : null;
}

/**
 * Writes a calculation. `createdAt` is when its engine answered: absent, now; a copy under another reference keeps
 * the one of the calculation it copies, so its reuse window is that calculation's and never starts again.
 * `tableAt`, beside the rates engine's rate rows, names the table the calculation was made from (the profile's
 * features as recorded before the rows were read).
 */
export async function insertPhisTaxCalculation(db: Db, scope: PhisTaxScope, calculation: {
  record: PhisTaxCalculation; profileRevision: number; fingerprint: string; request: unknown; binding: PhisPaymentProviderBinding | null;
  rateIds: (string | null)[] | null; tableAt: string | null; taxIdCheckId: string | null; evidence: { ipCountry: string | null }; createdAt?: string;
}) {
  await db.query(`INSERT INTO phis.tax_calculations (id, site_id, consumer_addon_id, profile_key, profile_revision, provider_key, fingerprint, tax_date, request, record,
      binding, engine, evidence, tax_id_check_id, expires_at, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14, $15::timestamptz, COALESCE($16::timestamptz, NOW()))`,
  [calculation.record.id, scope.siteId, scope.consumerAddonId, calculation.record.profileKey, calculation.profileRevision, calculation.record.providerKey,
    calculation.fingerprint, calculation.record.taxDate, JSON.stringify(calculation.request), JSON.stringify(calculation.record),
    calculation.binding ? JSON.stringify(calculation.binding) : null, calculation.rateIds ? JSON.stringify({ rateIds: calculation.rateIds, tableAt: calculation.tableAt }) : null,
    JSON.stringify(calculation.evidence), calculation.taxIdCheckId, calculation.record.expiresAt, calculation.createdAt ?? null]);
}

/** A calculation of the Site, of one consumer where `consumerAddonId` is given. */
export async function readPhisTaxCalculation(db: Db, siteId: number, id: string, consumerAddonId: string | null, lock = false): Promise<PhisStoredTaxCalculation | null> {
  const { rows } = await db.query<CalculationRow>(`SELECT * FROM phis.tax_calculations WHERE site_id = $1 AND id = $2::uuid AND ($3::text IS NULL OR consumer_addon_id = $3)
    ${lock ? "FOR UPDATE" : ""}`, [siteId, phisUuidParam(id), consumerAddonId]);
  return rows[0] ? calculationFromRow(rows[0]) : null;
}

/* Transactions */

type TransactionRow = { site_id: number; consumer_addon_id: string; reversal_mode: "full" | "partial" | null; binding: PhisPaymentProviderBinding | null; record: PhisTaxTransaction };
const transactionFromRow = (row: TransactionRow): PhisStoredTaxTransaction =>
  ({ siteId: row.site_id, consumerAddonId: row.consumer_addon_id, reversalMode: row.reversal_mode, binding: row.binding, record: row.record });

/**
 * Writes a transaction and its lines in the open transaction. `rateIds` names, per line, the rate row the
 * rates engine took (`null` for a tax service's line). `retainUntil` is the end of the posted year plus ten.
 */
export async function insertPhisTaxTransaction(db: Db, input: {
  record: PhisTaxTransaction; consumerAddonId: string; siteId: number; reversalMode: "full" | "partial" | null; binding: PhisPaymentProviderBinding | null;
  taxIdCheckId: string | null; rateIds: readonly (string | null)[]; retainUntil: string;
}) {
  const record = input.record;
  await db.query(`INSERT INTO phis.tax_transactions (id, site_id, consumer_addon_id, profile_key, provider_key, kind, mode, reference, calculation_id, reverses_id,
      reversal_mode, posted_at, currency, basis, base_minor, tax_minor, total_minor, flags, tax_id_check_id, payment_id, refund_id, binding, record, retain_until)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23::jsonb, $24::date)`,
  [record.id, input.siteId, input.consumerAddonId, record.profileKey, record.providerKey, record.kind, record.mode, record.reference, record.calculationId,
    record.reversesId, input.reversalMode, record.postedAt, record.currency, record.basis, record.base.minor, record.tax.minor, record.total.minor, record.flags,
    input.taxIdCheckId, record.payment?.paymentId ?? null, record.payment?.refundId ?? null, input.binding ? JSON.stringify(input.binding) : null,
    JSON.stringify(record), input.retainUntil]);
  for (const [position, line] of record.lines.entries()) {
    await db.query(`INSERT INTO phis.tax_transaction_lines (transaction_id, position, reference, category, amount_minor, tax_minor, rate_milli, jurisdiction, taxability, rate_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [record.id, position, line.reference, line.taxCategory, line.amountMinor, line.taxMinor, phisTaxLineRateMilli(line), line.jurisdiction, line.taxability,
      input.rateIds[position] ?? null]);
  }
}

export async function readPhisTaxTransaction(db: Db, siteId: number, id: string, consumerAddonId: string | null, lock = false): Promise<PhisStoredTaxTransaction | null> {
  const { rows } = await db.query<TransactionRow>(`SELECT site_id, consumer_addon_id, reversal_mode, binding, record FROM phis.tax_transactions
    WHERE site_id = $1 AND id = $2::uuid AND ($3::text IS NULL OR consumer_addon_id = $3) ${lock ? "FOR UPDATE" : ""}`, [siteId, phisUuidParam(id), consumerAddonId]);
  return rows[0] ? transactionFromRow(rows[0]) : null;
}

/** The consumer's transactions by its reference or by the transaction they answer (`reversesId`), oldest first. */
export async function listPhisTaxTransactionsOf(db: Db, scope: Pick<PhisTaxScope, "siteId" | "consumerAddonId">, filter: { reference: string } | { reversesId: string }) {
  const byReference = "reference" in filter;
  const { rows } = await db.query<TransactionRow>(`SELECT site_id, consumer_addon_id, reversal_mode, binding, record FROM phis.tax_transactions
    WHERE site_id = $1 AND consumer_addon_id = $2 AND ${byReference ? "reference = $3" : "reverses_id = $3::uuid"} ORDER BY created_at, id LIMIT 1000`,
  [scope.siteId, scope.consumerAddonId, byReference ? filter.reference : phisUuidParam(filter.reversesId)]);
  return rows.map(row => transactionFromRow(row).record);
}

/**
 * What answers a transaction, oldest first: the reversals of a sale and the reinstatements of those, or the
 * reinstatement of one reversal; nothing answers a reinstatement. For Accounting, whoever recorded them.
 */
export async function listPhisTaxAnswers(db: Db, siteId: number, id: string): Promise<PhisTaxTransaction[]> {
  const { rows } = await db.query<TransactionRow>(`SELECT site_id, consumer_addon_id, reversal_mode, binding, record FROM phis.tax_transactions
    WHERE site_id = $1 AND (reverses_id = $2::uuid OR reverses_id IN (SELECT id FROM phis.tax_transactions WHERE site_id = $1 AND reverses_id = $2::uuid))
    ORDER BY created_at, id LIMIT 1000`, [siteId, phisUuidParam(id)]);
  return rows.map(row => transactionFromRow(row).record);
}

/** Whether a reversal was taken back (`reinstate`): it gives nothing back any more. */
export async function isPhisTaxReversalTakenBack(db: Db, reversalId: string): Promise<boolean> {
  const { rowCount } = await db.query("SELECT 1 FROM phis.tax_transactions WHERE reverses_id = $1::uuid AND kind = 'reinstatement' LIMIT 1",
    [phisUuidParam(reversalId)]);
  return (rowCount ?? 0) > 0;
}

/** Whether a document of the Site that was not voided prints this transaction. */
export async function isPhisTaxTransactionOnDocument(db: Db, siteId: number, transactionId: string): Promise<boolean> {
  const { rowCount } = await db.query("SELECT 1 FROM phis.billing_documents WHERE site_id = $1 AND tax_transaction_id = $2::uuid AND status <> 'voided' LIMIT 1",
    [siteId, phisUuidParam(transactionId)]);
  return (rowCount ?? 0) > 0;
}

/* Operations */

type OperationRow = {
  id: string; site_id: number; consumer_addon_id: string; profile_key: string; action: PhisStoredTaxOperation["action"]; idempotency_key: string; request: Record<string, unknown>;
  transaction_id: string; calculation_id: string | null; reverses_id: string | null; command: PhisStoredTaxOperation["command"]; provider_idempotency_key: string;
  state: PhisStoredTaxOperation["state"]; error_code: string | null; binding: PhisPaymentProviderBinding | null; created_at: Date;
};
function operationFromRow(row: OperationRow): PhisStoredTaxOperation {
  return { id: row.id, siteId: row.site_id, consumerAddonId: row.consumer_addon_id, profileKey: row.profile_key, action: row.action, idempotencyKey: row.idempotency_key,
    request: row.request, transactionId: row.transaction_id, calculationId: row.calculation_id, reversesId: row.reverses_id, command: row.command,
    providerIdempotencyKey: row.provider_idempotency_key, state: row.state, errorCode: row.error_code, binding: row.binding,
    createdAt: row.created_at.toISOString() };
}

export async function findPhisTaxOperation(db: Db, scope: Pick<PhisTaxScope, "siteId" | "consumerAddonId">, action: PhisStoredTaxOperation["action"], key: string,
  lock = false) {
  const { rows } = await db.query<OperationRow>(`SELECT * FROM phis.tax_operations WHERE site_id = $1 AND consumer_addon_id = $2 AND action = $3 AND idempotency_key = $4
    ${lock ? "FOR UPDATE" : ""}`, [scope.siteId, scope.consumerAddonId, action, key]);
  return rows[0] ? operationFromRow(rows[0]) : null;
}

export async function readPhisTaxOperation(db: Db, id: string, lock = false) {
  const { rows } = await db.query<OperationRow>(`SELECT * FROM phis.tax_operations WHERE id = $1::uuid ${lock ? "FOR UPDATE" : ""}`, [phisUuidParam(id)]);
  return rows[0] ? operationFromRow(rows[0]) : null;
}

/** The operation that wrote, or is writing, a transaction. */
export async function findPhisTaxOperationOfTransaction(db: Db, transactionId: string) {
  const { rows } = await db.query<OperationRow>("SELECT * FROM phis.tax_operations WHERE transaction_id = $1::uuid", [phisUuidParam(transactionId)]);
  return rows[0] ? operationFromRow(rows[0]) : null;
}

/** The operation that recorded or is recording a calculation, unless it failed. */
export async function findPhisTaxRecordOperation(db: Db, calculationId: string) {
  const { rows } = await db.query<OperationRow>("SELECT * FROM phis.tax_operations WHERE calculation_id = $1::uuid AND action = 'record' AND state <> 'failed'", [calculationId]);
  return rows[0] ? operationFromRow(rows[0]) : null;
}

/**
 * The operations of one consumer whose idempotency key starts with `prefix`, oldest first: the attempts Core
 * made under its own keys for one payment's capture or one refund (`phis:payment:<id>:<n>`, `phis:refund:<id>:<n>`).
 */
export async function listPhisTaxOperationsByKeyPrefix(db: Db, scope: Pick<PhisTaxScope, "siteId" | "consumerAddonId">, action: "record" | "reverse", prefix: string) {
  const { rows } = await db.query<OperationRow>(`SELECT * FROM phis.tax_operations WHERE site_id = $1 AND consumer_addon_id = $2 AND action = $3
      AND left(idempotency_key, length($4)) = $4 ORDER BY created_at, id LIMIT 100`, [scope.siteId, scope.consumerAddonId, action, prefix]);
  return rows.map(operationFromRow);
}

/**
 * Whether a payment that has not ended states this calculation (`PhisPaymentStatedTaxes.calculationId`): Core
 * records it when the payment is captured, so nobody else may.
 */
export async function isPhisTaxCalculationCarriedByPayment(db: Db, siteId: number, calculationId: string): Promise<boolean> {
  const { rowCount } = await db.query(`SELECT 1 FROM phis.payments WHERE site_id = $1 AND record->'pricing'->>'tax' = 'stated'
      AND record->'pricing'->'taxes'->>'calculationId' = $2 AND record->>'status' NOT IN ('failed','expired','canceled') LIMIT 1`, [siteId, calculationId]);
  return (rowCount ?? 0) > 0;
}

/** Every reversal of a sale that succeeded or may still, and was not taken back: what is no longer left of its lines. */
export async function listPhisTaxReversalOperations(db: Db, reversesId: string) {
  const { rows } = await db.query<OperationRow>(`SELECT * FROM phis.tax_operations o WHERE o.reverses_id = $1::uuid AND o.action = 'reverse' AND o.state <> 'failed'
      AND NOT EXISTS (SELECT 1 FROM phis.tax_transactions t WHERE t.reverses_id = o.transaction_id AND t.kind = 'reinstatement')
    ORDER BY o.created_at, o.id`, [reversesId]);
  return rows.map(operationFromRow);
}

export async function insertPhisTaxOperation(db: Db, operation: PhisStoredTaxOperation) {
  try {
    await db.query(`INSERT INTO phis.tax_operations (id, site_id, consumer_addon_id, profile_key, action, idempotency_key, request, transaction_id, calculation_id,
        reverses_id, command, provider_idempotency_key, state, error_code, binding, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::jsonb, $12, $13, $14, $15::jsonb, $16::timestamptz)`,
    [operation.id, operation.siteId, operation.consumerAddonId, operation.profileKey, operation.action, operation.idempotencyKey, JSON.stringify(operation.request),
      operation.transactionId, operation.calculationId, operation.reversesId, JSON.stringify(operation.command), operation.providerIdempotencyKey, operation.state,
      operation.errorCode, operation.binding ? JSON.stringify(operation.binding) : null, operation.createdAt]);
  } catch (error) {
    // A concurrent request under the same key or for the same calculation won the reservation.
    if (isPhiPgError(error, "23505")) throw new PhisTaxError("idempotency_conflict", "Another operation holds this key or this calculation.");
    throw error;
  }
}

export async function writePhisTaxOperation(db: Db, id: string, change: { state: PhisStoredTaxOperation["state"]; errorCode?: string | null; binding?: PhisPaymentProviderBinding | null }) {
  await db.query("UPDATE phis.tax_operations SET state = $2, error_code = $3, binding = COALESCE($4::jsonb, binding), updated_at = NOW() WHERE id = $1::uuid",
    [phisUuidParam(id), change.state, change.errorCode ?? null, change.binding ? JSON.stringify(change.binding) : null]);
}

/** Operations a tax service left open, oldest first, with their Site's key: what `taxes.operations.recover` asks again. */
export async function listUnresolvedPhisTaxOperations(db: Db, limit: number): Promise<(PhisStoredTaxOperation & { siteKey: string })[]> {
  const { rows } = await db.query<OperationRow & { site_key: string }>(`SELECT o.*, s.key AS site_key FROM phis.tax_operations o JOIN phis.sites s ON s.id = o.site_id
    WHERE o.state IN ('reserved','pending','indeterminate') AND o.updated_at < NOW() - INTERVAL '2 minutes' ORDER BY o.updated_at LIMIT $1`, [limit]);
  return rows.map(row => ({ ...operationFromRow(row), siteKey: row.site_key }));
}

/* Accounting: journal and report */

export type PhisTaxJournalFilter = {
  profileKey?: string | null; consumerAddonId?: string | null; from?: string | null; to?: string | null; limit: number; mode?: "test" | "live" | null;
  /** The id of the last transaction a page answered; the next page starts behind it. */
  after?: string | null;
};

/**
 * The Site's recorded transactions, newest first, posted in `[from, to]` (dates in the Site's time zone).
 */
export async function listPhisTaxJournal(db: Db, siteId: number, timeZone: string, filter: PhisTaxJournalFilter): Promise<PhisTaxTransaction[]> {
  const { rows } = await db.query<{ record: PhisTaxTransaction }>(`SELECT record FROM phis.tax_transactions WHERE site_id = $1
      AND ($2::text IS NULL OR profile_key = $2) AND ($3::text IS NULL OR consumer_addon_id = $3)
      AND ($4::date IS NULL OR (posted_at AT TIME ZONE $6)::date >= $4::date) AND ($5::date IS NULL OR (posted_at AT TIME ZONE $6)::date <= $5::date)
      AND ($8::text IS NULL OR mode = $8)
      AND ($9::uuid IS NULL OR (posted_at, id) < (SELECT t.posted_at, t.id FROM phis.tax_transactions t WHERE t.site_id = $1 AND t.id = $9::uuid))
    ORDER BY posted_at DESC, id DESC LIMIT $7`,
  [siteId, filter.profileKey ?? null, filter.consumerAddonId ?? null, filter.from ?? null, filter.to ?? null, timeZone, filter.limit, filter.mode ?? null,
    filter.after ?? null]);
  return rows.map(row => row.record);
}

export type PhisTaxReportSum = {
  profileKey: string;
  jurisdiction: string | null;
  rateMilli: number | null;
  currency: string;
  taxability: string;
  kind: PhisTaxTransaction["kind"];
  /** The taxable base without tax, in minor units of `currency`. */
  baseMinor: string;
  taxMinor: string;
  lines: number;
};

/**
 * The live ledger's lines posted in `[from, to]` (dates in the Site's time zone), summed per profile,
 * jurisdiction, rate, currency, taxability and kind. The base is net of tax whatever the basis: under `final`
 * a line's amount holds its tax. No currency is converted (owner, decision 8).
 */
export async function sumPhisTaxReport(db: Db, siteId: number, timeZone: string, range: { from: string; to: string; profileKey?: string | null }): Promise<PhisTaxReportSum[]> {
  const { rows } = await db.query<{ profile_key: string; jurisdiction: string | null; rate_milli: number | null; currency: string; taxability: string; kind: PhisTaxTransaction["kind"];
    base: string; tax: string; lines: number }>(`SELECT t.profile_key, l.jurisdiction, l.rate_milli, t.currency, l.taxability, t.kind,
      SUM(CASE t.basis WHEN 'final' THEN l.amount_minor - l.tax_minor ELSE l.amount_minor END)::text AS base, SUM(l.tax_minor)::text AS tax, count(*)::int AS lines
    FROM phis.tax_transactions t JOIN phis.tax_transaction_lines l ON l.transaction_id = t.id
    WHERE t.site_id = $1 AND t.mode = 'live' AND (t.posted_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date AND ($5::text IS NULL OR t.profile_key = $5)
    GROUP BY t.profile_key, l.jurisdiction, l.rate_milli, t.currency, l.taxability, t.kind
    ORDER BY t.profile_key, l.jurisdiction NULLS LAST, l.rate_milli NULLS LAST, t.currency, l.taxability, t.kind`,
  [siteId, range.from, range.to, timeZone, range.profileKey ?? null]);
  return rows.map(row => ({ profileKey: row.profile_key, jurisdiction: row.jurisdiction, rateMilli: row.rate_milli, currency: row.currency, taxability: row.taxability,
    kind: row.kind, baseMinor: row.base, taxMinor: row.tax, lines: row.lines }));
}

/* Retention */

/**
 * Forgets what nothing needs any more: calculations past their expiry that were never recorded and that no
 * payment which may still be captured (or was) states, and tax id checks older than `checkDays` that no
 * calculation or transaction names. Bounded per call.
 */
export async function prunePhisTaxLedger(db: Db, checkDays: number, limit: number) {
  const calculations = await db.query(`DELETE FROM phis.tax_calculations c WHERE c.id IN (
      SELECT c2.id FROM phis.tax_calculations c2 WHERE c2.expires_at < NOW()
        AND NOT EXISTS (SELECT 1 FROM phis.tax_transactions t WHERE t.calculation_id = c2.id)
        AND NOT EXISTS (SELECT 1 FROM phis.tax_operations o WHERE o.calculation_id = c2.id)
        -- A payment that may still be captured, or was, is recorded by Core from its calculation.
        AND NOT EXISTS (SELECT 1 FROM phis.payments p WHERE p.site_id = c2.site_id AND p.record->'pricing'->>'tax' = 'stated'
          AND p.record->'pricing'->'taxes'->>'calculationId' = c2.id::text AND p.record->>'status' NOT IN ('failed','expired','canceled'))
      ORDER BY c2.expires_at LIMIT $1)`, [limit]);
  const checks = await db.query(`DELETE FROM phis.tax_id_checks k WHERE k.id IN (
      SELECT k2.id FROM phis.tax_id_checks k2 WHERE k2.checked_at < NOW() - $1::int * INTERVAL '1 day'
        AND NOT EXISTS (SELECT 1 FROM phis.tax_calculations c WHERE c.tax_id_check_id = k2.id)
        AND NOT EXISTS (SELECT 1 FROM phis.tax_transactions t WHERE t.tax_id_check_id = k2.id)
      ORDER BY k2.checked_at LIMIT $2)`, [checkDays, limit]);
  return { calculations: calculations.rowCount ?? 0, checks: checks.rowCount ?? 0 };
}
