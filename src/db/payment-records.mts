import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { PhisPaymentSettlement } from "@phis/contracts/payments";
import type { PhisStoredPayment } from "../lib/payments/types.ts";
import { phisUuidParam } from "./uuid-param.mts";

type Db = Pick<PoolClient, "query">;

/**
 * What Core still does after a capture or a succeeded refund (PAYMENTS.md, records): the Provider's documents
 * into `billing:v1`, what the payment settled, and under `stated` the tax -- the sale recorded at the capture,
 * the reversal of a refund (`taxes:v1`, TAXES.md). One task per payment, refund and kind, written in the
 * transaction that recorded the fact, done by the Core job `payments.records.collect`.
 */
export type PhisPaymentRecordKind = "documents" | "settlements" | "tax";

export type PhisPaymentRecordTask = {
  id: string;
  siteId: number;
  siteKey: string;
  consumerAddonId: string;
  paymentId: string;
  refundId: string | null;
  kind: PhisPaymentRecordKind;
  attempts: number;
  createdAt: string;
  /** When Core observed the capture or the refund: the instant a tax is posted at, never moved by a retry. */
  factAt: string;
  leaseToken: string;
};

/** Writes the tasks a fact owes, once each: the same capture observed twice owes nothing more. */
export async function enqueuePhisPaymentRecordTasks(db: Db, payment: Pick<PhisStoredPayment, "siteId" | "record">,
  refundIds: readonly (string | null)[], kinds: { documents: boolean; settlements: boolean; tax: boolean }) {
  // The tax first: written first, it is taken first in a run, and the documents of the same fact wait for it.
  const wanted = (["tax", "documents", "settlements"] as const).filter(kind => kinds[kind]);
  if (wanted.length === 0 || refundIds.length === 0) return;
  await db.query(`INSERT INTO phis.payment_record_tasks (site_id, payment_id, refund_id, kind)
    SELECT $1::smallint, $2::uuid, refund.id, kind.kind
    FROM unnest($3::uuid[]) WITH ORDINALITY AS refund(id, position) CROSS JOIN unnest($4::text[]) WITH ORDINALITY AS kind(kind, position)
    ORDER BY refund.position, kind.position
    ON CONFLICT (payment_id, refund_id, kind) DO NOTHING`,
  [payment.siteId, payment.record.id, refundIds, wanted]);
}

/**
 * Asks again for what a fact's task collected, because something moved after it was done (a dispute, a refund
 * that came back): pending from now, with its 14 days counted anew, and taken from a run that holds it. Nothing
 * where no such task was written (the method reports no settlements).
 */
export async function reopenPhisPaymentRecordTask(db: Db, paymentId: string, refundId: string | null, kind: PhisPaymentRecordKind) {
  await db.query(`UPDATE phis.payment_record_tasks SET state = 'pending', attempts = 0, next_attempt_at = NOW(), created_at = NOW(),
      last_error = NULL, lease_token = NULL, lease_until = NULL, updated_at = NOW()
    WHERE payment_id = $1::uuid AND refund_id IS NOT DISTINCT FROM $2::uuid AND kind = $3`, [phisUuidParam(paymentId), refundId, kind]);
}

/**
 * Whether the movements a dispute in this state has made are not all recorded: an open or lost one without a
 * withdrawal (an inquiry has none until it becomes a chargeback), a won one whose withdrawal has not returned.
 */
export async function lacksPhisPaymentDisputeSettlements(db: Db, paymentId: string, state: "open" | "won" | "lost"): Promise<boolean> {
  const { rows } = await db.query<{ withdrawn: boolean | null; returned: boolean | null }>(`SELECT bool_or(kind = 'dispute') AS withdrawn,
      bool_or(kind = 'dispute-returned') AS returned FROM phis.payment_settlements WHERE payment_id = $1::uuid`, [phisUuidParam(paymentId)]);
  const { withdrawn, returned } = rows[0]!;
  return state === "won" ? !!withdrawn && !returned : !withdrawn;
}

/**
 * The tasks whose next attempt has come, each taken under a lease so that a second run leaves them alone;
 * `SKIP LOCKED` keeps two Instances from waiting on each other.
 */
export async function claimDuePhisPaymentRecordTasks(db: Db, limit: number, leaseSeconds: number,
  kinds: readonly PhisPaymentRecordKind[] = ["documents", "settlements", "tax"]): Promise<PhisPaymentRecordTask[]> {
  const token = randomUUID();
  const { rows } = await db.query<{ id: string; site_id: number; site_key: string; consumer_addon_id: string; payment_id: string; refund_id: string | null;
    kind: PhisPaymentRecordKind; attempts: number; created_at: Date; fact_at: Date }>(`UPDATE phis.payment_record_tasks t
    SET lease_token = $1, lease_until = NOW() + make_interval(secs => $2)
    FROM phis.payments p, phis.sites s
    WHERE p.id = t.payment_id AND s.id = t.site_id AND t.id IN (
      SELECT id FROM phis.payment_record_tasks
      WHERE state = 'pending' AND next_attempt_at <= NOW() AND (lease_until IS NULL OR lease_until <= NOW()) AND kind = ANY($4::text[])
      ORDER BY next_attempt_at, id LIMIT $3 FOR UPDATE SKIP LOCKED)
    RETURNING t.id::text, t.site_id, s.key AS site_key, p.consumer_addon_id, t.payment_id::text, t.refund_id::text, t.kind, t.attempts, t.created_at, t.fact_at`,
  [token, leaseSeconds, limit, kinds]);
  // The order the run works them in: by when they fall due, a fact's tax before its documents.
  return rows.sort((a, b) => Number(BigInt(a.id) - BigInt(b.id))).map(row => ({ id: row.id, siteId: row.site_id, siteKey: row.site_key,
    consumerAddonId: row.consumer_addon_id, paymentId: row.payment_id, refundId: row.refund_id, kind: row.kind, attempts: row.attempts,
    createdAt: row.created_at.toISOString(), factAt: row.fact_at.toISOString(), leaseToken: token }));
}

/** The state of one task of a fact; `null` where none was written (the fact owes no such task). */
export async function readPhisPaymentRecordTaskState(db: Db, paymentId: string, refundId: string | null, kind: PhisPaymentRecordKind) {
  const { rows } = await db.query<{ state: "pending" | "done" | "failed" }>(`SELECT state FROM phis.payment_record_tasks
    WHERE payment_id = $1::uuid AND refund_id IS NOT DISTINCT FROM $2::uuid AND kind = $3`, [phisUuidParam(paymentId), refundId, kind]);
  return rows[0]?.state ?? null;
}

/** Whether a run holds the task of a fact now. */
export async function isPhisPaymentRecordTaskRunning(db: Db, paymentId: string, refundId: string, kind: PhisPaymentRecordKind) {
  const { rowCount } = await db.query("SELECT 1 FROM phis.payment_record_tasks WHERE payment_id = $1::uuid AND refund_id = $2::uuid AND kind = $3 AND lease_until > NOW()",
    [paymentId, refundId, kind]);
  return (rowCount ?? 0) > 0;
}

export type PhisPaymentRecordTaskRow = {
  paymentId: string; refundId: string | null; consumerAddonId: string; reference: string; state: "pending" | "done" | "failed"; attempts: number;
  lastError: string | null; factAt: string; createdAt: string; nextAttemptAt: string;
};

/**
 * A Site's tasks of one kind, newest fact first, in one state or every state: for the tax, the failed
 * recordings Admin and Accountant are shown (design/TAXES.md section 14) and what is still pending. `after`
 * names the fact of the last task a page answered (its payment, and its refund or `null` for the capture);
 * the next page starts behind it.
 */
export async function listPhisPaymentRecordTasks(db: Db, siteId: number, kind: PhisPaymentRecordKind, state: "pending" | "done" | "failed" | null, limit: number,
  after: { paymentId: string; refundId: string | null } | null = null): Promise<PhisPaymentRecordTaskRow[]> {
  const { rows } = await db.query<{ payment_id: string; refund_id: string | null; consumer_addon_id: string; reference: string; state: PhisPaymentRecordTaskRow["state"];
    attempts: number; last_error: string | null; fact_at: Date; created_at: Date; next_attempt_at: Date }>(`SELECT t.payment_id::text, t.refund_id::text,
      p.consumer_addon_id, p.record->>'reference' AS reference, t.state, t.attempts, t.last_error, t.fact_at, t.created_at, t.next_attempt_at
    FROM phis.payment_record_tasks t JOIN phis.payments p ON p.id = t.payment_id
    WHERE t.site_id = $1 AND t.kind = $2 AND ($3::text IS NULL OR t.state = $3)
      AND ($5::uuid IS NULL OR (t.fact_at, t.id) < (SELECT c.fact_at, c.id FROM phis.payment_record_tasks c
        WHERE c.site_id = $1 AND c.kind = $2 AND c.payment_id = $5::uuid AND c.refund_id IS NOT DISTINCT FROM $6::uuid))
    ORDER BY t.fact_at DESC, t.id DESC LIMIT $4`, [siteId, kind, state, limit, after?.paymentId ?? null, after?.refundId ?? null]);
  return rows.map(row => ({ paymentId: row.payment_id, refundId: row.refund_id, consumerAddonId: row.consumer_addon_id, reference: row.reference, state: row.state,
    attempts: row.attempts, lastError: row.last_error, factAt: row.fact_at.toISOString(), createdAt: row.created_at.toISOString(),
    nextAttemptAt: row.next_attempt_at.toISOString() }));
}

/**
 * What became of one attempt. `done`: nothing is left to collect. `retry`: asked again at `next`, counting
 * an attempt where the Provider answered (`counted`); `failed`: given up, with the reason. Only the run that
 * holds the lease writes.
 */
export async function finishPhisPaymentRecordTask(db: Db, task: Pick<PhisPaymentRecordTask, "id" | "leaseToken">,
  outcome: { state: "done" } | { state: "retry"; next: Date; counted: boolean; error: string | null } | { state: "failed"; error: string }) {
  await db.query(`UPDATE phis.payment_record_tasks SET lease_token = NULL, lease_until = NULL, state = $3,
      attempts = attempts + CASE WHEN $4::boolean THEN 1 ELSE 0 END, next_attempt_at = COALESCE($5::timestamptz, next_attempt_at),
      last_error = $6, updated_at = NOW()
    WHERE id = $1::bigint AND lease_token = $2`,
  [task.id, task.leaseToken, outcome.state === "retry" ? "pending" : outcome.state, outcome.state !== "done" && (outcome.state === "failed" || outcome.counted),
    outcome.state === "retry" ? outcome.next : null, outcome.state === "done" ? null : outcome.error]);
}

/**
 * Starts a task that was given up again from its first retry (`phis billing documents retry`, `phis tax
 * recordings retry`, `phis payment settlements retry`): every failed one of the payment's of this kind, or only
 * the refund's (`null`: the capture's) where `refundId` is given; `paymentId` `null` is every payment of the Site.
 * `fact_at` stays: a retried tax is posted when the fact happened.
 */
export async function retryPhisPaymentRecordTasks(db: Db, siteId: number, paymentId: string | null, kind: PhisPaymentRecordKind, refundId?: string | null): Promise<number> {
  const { rowCount } = await db.query(`UPDATE phis.payment_record_tasks SET state = 'pending', attempts = 0, next_attempt_at = NOW(), created_at = NOW(),
      last_error = NULL, updated_at = NOW()
    WHERE site_id = $1 AND ($6::boolean IS FALSE OR payment_id = $2::uuid) AND kind = $3 AND state = 'failed'
      AND ($4::boolean IS FALSE OR refund_id IS NOT DISTINCT FROM $5::uuid)`,
  // A payment id that is not one names no row: that every payment is meant is said apart from it.
  [siteId, phisUuidParam(paymentId), kind, refundId !== undefined, refundId ?? null, paymentId !== null]);
  return rowCount ?? 0;
}

type SettlementRow = {
  id: string; payment_id: string; kind: PhisPaymentSettlement["kind"]; refund_id: string | null; provider_reference: string;
  gross_currency: string; gross_minor: string; settled_currency: string; settled_minor: string; fee_minor: string;
  withheld_tax_minor: string | null; net_minor: string; exchange_rate: string | null; available_at: Date | null; booked_at: Date; recorded_at: Date;
};

function settlementFromRow(row: SettlementRow): PhisPaymentSettlement {
  const settled = (minor: string) => ({ currency: row.settled_currency, minor });
  return {
    id: row.id, paymentId: row.payment_id, kind: row.kind, refundId: row.refund_id, reference: row.provider_reference,
    gross: { currency: row.gross_currency, minor: row.gross_minor }, settled: settled(row.settled_minor), fee: settled(row.fee_minor),
    withheldTax: row.withheld_tax_minor === null ? null : settled(row.withheld_tax_minor), net: settled(row.net_minor),
    // NUMERIC answers trailing zeros; the Provider's string had none it needed.
    exchangeRate: row.exchange_rate === null ? null : row.exchange_rate.replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, ""),
    availableAt: row.available_at?.toISOString() ?? null, bookedAt: row.booked_at.toISOString(), recordedAt: row.recorded_at.toISOString(),
  };
}

/** Oldest first, as booked. */
export async function listPhisPaymentSettlements(db: Db, siteId: number, paymentId: string): Promise<PhisPaymentSettlement[]> {
  const { rows } = await db.query<SettlementRow>(`SELECT id::text, payment_id::text, kind, refund_id::text, provider_reference, gross_currency,
      gross_minor::text, settled_currency, settled_minor::text, fee_minor::text, withheld_tax_minor::text, net_minor::text, exchange_rate::text,
      available_at, booked_at, recorded_at
    FROM phis.payment_settlements WHERE site_id = $1 AND payment_id = $2::uuid ORDER BY booked_at, recorded_at, id LIMIT 500`, [siteId, phisUuidParam(paymentId)]);
  return rows.map(settlementFromRow);
}

/**
 * Records settlements as the Provider reported them, signed from the merchant's side, each once by its
 * reference per profile; a record seen before is never rewritten. The caller has checked the sum. Answers how many were new.
 */
export async function insertPhisPaymentSettlements(db: Db, input: {
  siteId: number; profileKey: string; paymentId: string;
  records: readonly (Omit<PhisPaymentSettlement, "id" | "paymentId" | "recordedAt">)[];
}): Promise<number> {
  let inserted = 0;
  for (const record of input.records) {
    const { rowCount } = await db.query(`INSERT INTO phis.payment_settlements (id, site_id, profile_key, payment_id, refund_id, provider_reference,
        gross_currency, gross_minor, settled_currency, settled_minor, fee_minor, withheld_tax_minor, net_minor, exchange_rate, available_at, booked_at, kind)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint, $9, $10::bigint, $11::bigint, $12::bigint, $13::bigint, $14::numeric, $15, $16, $17)
      ON CONFLICT (site_id, profile_key, provider_reference) DO NOTHING`,
    [randomUUID(), input.siteId, input.profileKey, input.paymentId, record.refundId, record.reference,
      record.gross.currency, record.gross.minor, record.settled.currency, record.settled.minor, record.fee.minor, record.withheldTax?.minor ?? null,
      record.net.minor, record.exchangeRate, record.availableAt, record.bookedAt, record.kind]);
    inserted += rowCount ?? 0;
  }
  return inserted;
}

/** Which of the payment's capture (`null`) and refunds have at least one settlement recorded. */
export async function listSettledPhisPaymentParts(db: Db, paymentId: string): Promise<(string | null)[]> {
  const { rows } = await db.query<{ refund_id: string | null }>(`SELECT DISTINCT refund_id::text FROM phis.payment_settlements WHERE payment_id = $1::uuid`, [phisUuidParam(paymentId)]);
  return rows.map(row => row.refund_id);
}
