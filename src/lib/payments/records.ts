import type { Pool } from "pg";
import type { PhisPaymentProviderSettlement, PhisPaymentProviderV1, PhisPaymentSettlement } from "@phis/contracts/payments";
import {
  claimDuePhisPaymentRecordTasks, finishPhisPaymentRecordTask, insertPhisPaymentSettlements, listSettledPhisPaymentParts, readPhisPaymentRecordTaskState,
  type PhisPaymentRecordKind, type PhisPaymentRecordTask,
} from "../../db/payment-records.mts";
import { listPhisPaymentRefunds, readPhisPayment, readPhisPaymentProfile } from "../../db/payments.mts";
import { withPoolTransaction } from "../db-transaction.ts";
import { PHIS_PAYMENT_CALL_TIMEOUT_MS, PHIS_PAYMENT_LEASE_SECONDS } from "../constants/payments.ts";
import { PHIS_PAYMENT_CURRENCY_EXPONENTS, isPhisPaymentSettlementBalanced } from "@phis/contracts/payments";
import { PhisPaymentError, requirePhisPaymentReference, validatePhisPaymentMoney } from "./validation.ts";
import type { PhisPaymentProfile, PhisStoredPayment } from "./types.ts";

/**
 * The Core job `payments.records.collect` (PAYMENTS.md, records): what a Provider documents and settles for
 * a capture or a succeeded refund, asked after the fact and again until it is all there.
 *
 * Bounded per run, safe to run twice and from two Instances at once: every task is taken under a lease, a
 * settlement is recorded once by its reference, and a document once by its reference. A Provider that
 * cannot be reached uses no attempt; one that answers "not yet" uses one. After 14 days a task is given up.
 */

const MINUTE = 60_000;
/** After the first, second, third and fourth attempt; daily from then on. */
const RETRY_DELAYS_MS = [5 * MINUTE, 15 * MINUTE, 60 * MINUTE, 6 * 60 * MINUTE];
const DAY_MS = 24 * 60 * MINUTE;
export const PHIS_PAYMENT_RECORDS_GIVE_UP_DAYS = 14;
export const PHIS_PAYMENT_RECORDS_BATCH = 50;

/** When an attempt after `attempts` counted ones is made. */
export function nextPhisPaymentRecordAttempt(attempts: number, now = new Date()): Date {
  return new Date(now.getTime() + (RETRY_DELAYS_MS[attempts] ?? DAY_MS));
}

/** Not yet all there: ask again, or give up where the task is older than the 14 days. */
export function phisPaymentRecordRetry(task: Pick<PhisPaymentRecordTask, "attempts" | "createdAt">, counted: boolean, error: string | null, now = new Date()) {
  const next = nextPhisPaymentRecordAttempt(task.attempts + (counted ? 1 : 0), now);
  if (next.getTime() > Date.parse(task.createdAt) + PHIS_PAYMENT_RECORDS_GIVE_UP_DAYS * DAY_MS) {
    return { state: "failed" as const, error: error ?? "The Provider did not complete the records within 14 days." };
  }
  return { state: "retry" as const, next, counted, error };
}

const SETTLEMENT_KINDS: readonly PhisPaymentSettlement["kind"][] = ["capture", "refund", "refund-returned", "dispute", "dispute-returned", "adjustment"];
const ISO = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));

/**
 * The settlements a Provider reported for a payment, checked and given Core's ids: gross in the payment's
 * currency, the signed amounts in one settlement currency adding up, a refund's record (also a failed refund
 * coming back) named by a refund Core knows. A record of a
 * refund Core has not observed yet is left for the next attempt.
 */
export function readPhisPaymentProviderSettlements(payment: PhisStoredPayment, refunds: readonly { id: string; reference: string | null }[],
  records: readonly PhisPaymentProviderSettlement[]): { records: Omit<PhisPaymentSettlement, "id" | "paymentId" | "recordedAt">[]; unknownRefund: boolean } {
  const fail = (): never => { throw new PhisPaymentError("provider_unavailable", "Provider returned inconsistent settlement facts."); };
  if (!Array.isArray(records) || records.length > 200) fail();
  const seen = new Set<string>();
  let unknownRefund = false;
  const result: Omit<PhisPaymentSettlement, "id" | "paymentId" | "recordedAt">[] = [];
  for (const record of records) {
    try {
      requirePhisPaymentReference(record.reference);
      if (seen.has(record.reference)) fail();
      seen.add(record.reference);
      // Gross is the payment's or refund's magnitude in its own currency; the rest is signed from the
      // merchant's side and must add up (`isPhisPaymentSettlementBalanced`, the contract's one sum check).
      validatePhisPaymentMoney(record.gross, false);
      if (record.gross.currency !== payment.record.amount.currency || !Object.hasOwn(PHIS_PAYMENT_CURRENCY_EXPONENTS, record.settled?.currency ?? "")
        || !isPhisPaymentSettlementBalanced(record)) fail();
      if (record.exchangeRate !== null && (typeof record.exchangeRate !== "string" || !/^[0-9]{1,10}(\.[0-9]{1,10})?$/.test(record.exchangeRate)
        || Number(record.exchangeRate) <= 0)) fail();
      if ((record.availableAt !== null && !ISO(record.availableAt)) || !ISO(record.bookedAt)) fail();
      // A refund's movement, and only that, names its refund.
      if (!SETTLEMENT_KINDS.includes(record.kind) || (record.refund !== null) !== (record.kind === "refund" || record.kind === "refund-returned")) fail();
    } catch (error) { if (error instanceof PhisPaymentError && error.code === "provider_unavailable") throw error; fail(); }
    let refundId: string | null = null;
    if (record.refund !== null) {
      const refund = refunds.find(entry => entry.reference !== null && entry.reference === record.refund!.reference);
      if (!refund) { unknownRefund = true; continue; }
      refundId = refund.id;
    }
    result.push({ kind: record.kind, refundId, reference: record.reference, gross: { ...record.gross }, settled: { ...record.settled }, fee: { ...record.fee },
      withheldTax: record.withheldTax ? { ...record.withheldTax } : null, net: { ...record.net }, exchangeRate: record.exchangeRate,
      availableAt: record.availableAt === null ? null : new Date(record.availableAt).toISOString(), bookedAt: new Date(record.bookedAt).toISOString() });
  }
  return { records: result, unknownRefund };
}

/** One settlements task: `done` once the capture or refund it stands for is recorded and the Provider says it is complete. */
async function collectSettlements(pool: Pool, task: PhisPaymentRecordTask, payment: PhisStoredPayment, profile: PhisPaymentProfile,
  provider: PhisPaymentProviderV1, signal: AbortSignal): Promise<"done" | "partial"> {
  if (!provider.observeSettlements) throw new PhisPaymentError("unsupported_operation", "The Provider declares settlement records and does not report them.");
  // db-boundary-exempt: the Provider executes a PSP HTTP call and receives no database handle.
  const answer = await provider.observeSettlements({ binding: payment.binding!, signal: AbortSignal.any([signal, AbortSignal.timeout(PHIS_PAYMENT_CALL_TIMEOUT_MS)]) });
  if (!answer || (answer.state !== "complete" && answer.state !== "partial")) throw new PhisPaymentError("provider_unavailable");
  const refunds = (await listPhisPaymentRefunds(pool, payment.record.id)).map(refund => ({ id: refund.record.id, reference: refund.binding?.reference ?? null }));
  const read = readPhisPaymentProviderSettlements(payment, refunds, answer.records);
  await withPoolTransaction(pool, db => insertPhisPaymentSettlements(db, { siteId: payment.siteId, profileKey: profile.key, paymentId: payment.record.id, records: read.records }));
  const settled = await listSettledPhisPaymentParts(pool, payment.record.id);
  return answer.state === "complete" && !read.unknownRefund && settled.includes(task.refundId) ? "done" : "partial";
}

export type PhisPaymentRecordCollector = (input: {
  task: PhisPaymentRecordTask; payment: PhisStoredPayment; profile: PhisPaymentProfile; provider: PhisPaymentProviderV1; signal: AbortSignal;
}) => Promise<"done" | "partial">;

/**
 * One `tax` task (design/TAXES.md section 11): the sale recorded at the capture, or the reversal of a refund,
 * through `taxes:v1`'s engine and never the payment Provider. `done` once the payment or refund names its
 * transaction; `wait` where it cannot yet (a refund whose sale is not recorded, a tax service that did not
 * answer): asked again without counting an attempt. A refusal of the engine is thrown as a `PhisTaxError`-like
 * error with a `code`; it gives the task up at once, for staff to retry.
 */
export type PhisPaymentTaxRecorder = (input: { task: PhisPaymentRecordTask; payment: PhisStoredPayment; signal: AbortSignal }) => Promise<"done" | "wait">;

/** A refusal that a retry of the same will not change; anything else is asked again. */
export class PhisPaymentTaxRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; this.name = "PhisPaymentTaxRefusal"; }
}

/**
 * One run of the job: the tasks that are due, each done, asked again later, or given up. `resolveProvider`
 * reaches the Provider as the schedule does; `collectDocuments` is the archive's (`billing:v1`), `recordTax`
 * the tax's (`taxes:v1`). Answers the Sites whose documents or payments changed, for the event delivery, and
 * what was done.
 */
export async function collectPhisPaymentRecords(input: {
  pool: Pool;
  signal: AbortSignal;
  resolveProvider: (profile: PhisPaymentProfile, siteKey: string) => Promise<PhisPaymentProviderV1>;
  /** Absent: documents tasks wait for a run that has the archive. */
  collectDocuments?: PhisPaymentRecordCollector;
  /** Absent: tax tasks wait for a run that has `taxes:v1`'s engine (the CLI's has none). */
  recordTax?: PhisPaymentTaxRecorder;
  failed?: (task: PhisPaymentRecordTask, error: unknown) => void;
  /** A task given up after its 14 days: what it was collecting is marked as given up (documents `failed`). */
  gaveUp?: (task: PhisPaymentRecordTask) => Promise<void>;
  limit?: number;
}): Promise<{ claimed: number; done: number; failed: number; siteIds: number[] }> {
  const kinds: PhisPaymentRecordKind[] = ["settlements", ...(input.collectDocuments ? ["documents" as const] : []), ...(input.recordTax ? ["tax" as const] : [])];
  const tasks = await withPoolTransaction(input.pool, db => claimDuePhisPaymentRecordTasks(db, input.limit ?? PHIS_PAYMENT_RECORDS_BATCH, PHIS_PAYMENT_LEASE_SECONDS * 5, kinds));
  let done = 0; let failed = 0;
  const siteIds = new Set<number>();
  for (const task of tasks) {
    if (input.signal.aborted) {
      await finishPhisPaymentRecordTask(input.pool, task, { state: "retry", next: new Date(), counted: false, error: null });
      continue;
    }
    let outcome: Parameters<typeof finishPhisPaymentRecordTask>[2];
    if (task.kind === "tax") {
      outcome = await recordTaxTask(input.pool, task, input.recordTax!, input.signal, input.failed);
      await finishPhisPaymentRecordTask(input.pool, task, outcome);
      // A recorded tax changed the payment or the refund, which owes `payment.changed`.
      if (outcome.state === "done") { done += 1; siteIds.add(task.siteId); }
      if (outcome.state === "failed") failed += 1;
      continue;
    }
    // Under `stated` a fact's documents name its tax transaction: they wait while its tax task is still pending.
    if (task.kind === "documents" && await readPhisPaymentRecordTaskState(input.pool, task.paymentId, task.refundId, "tax") === "pending") {
      await finishPhisPaymentRecordTask(input.pool, task, phisPaymentRecordRetry(task, false, "The tax of this payment is not recorded yet."));
      continue;
    }
    try {
      const payment = await readPhisPayment(input.pool, task.siteId, task.paymentId);
      const profile = payment ? await readPhisPaymentProfile(input.pool, task.siteId, payment.record.profileKey) : null;
      if (!payment || !profile || !payment.binding) throw new PhisPaymentError("not_found", "The payment of this task cannot be asked about any more.");
      let provider: PhisPaymentProviderV1;
      try { provider = await input.resolveProvider(profile, task.siteKey); }
      catch (error) {
        // Not the customer's or the Provider's answer: no attempt is used.
        outcome = phisPaymentRecordRetry(task, false, error instanceof Error ? error.message : String(error));
        await finishPhisPaymentRecordTask(input.pool, task, outcome);
        if (outcome.state === "failed") { failed += 1; await input.gaveUp?.(task).catch(error => input.failed?.(task, error)); }
        continue;
      }
      const result = task.kind === "settlements"
        ? await collectSettlements(input.pool, task, payment, profile, provider, input.signal)
        : await input.collectDocuments!({ task, payment, profile, provider, signal: input.signal });
      if (task.kind === "documents") siteIds.add(task.siteId);
      outcome = result === "done" ? { state: "done" } : phisPaymentRecordRetry(task, true, null);
    } catch (error) {
      input.failed?.(task, error);
      // A Provider that threw was not reached; one that answered something Core refuses did answer, and that counts.
      const unreachable = !(error instanceof PhisPaymentError);
      outcome = error instanceof PhisPaymentError && (error.code === "not_found" || error.code === "unsupported_operation")
        ? { state: "failed", error: error.message }
        : phisPaymentRecordRetry(task, !unreachable, error instanceof Error ? error.message : String(error));
    }
    await finishPhisPaymentRecordTask(input.pool, task, outcome);
    if (outcome.state === "done") done += 1;
    if (outcome.state === "failed") { failed += 1; await input.gaveUp?.(task).catch(error => input.failed?.(task, error)); }
  }
  return { claimed: tasks.length, done, failed, siteIds: [...siteIds] };
}

/** One tax task: done, asked again without counting, or given up -- at once on a refusal, after 14 days otherwise. */
async function recordTaxTask(pool: Pool, task: PhisPaymentRecordTask, recordTax: PhisPaymentTaxRecorder, signal: AbortSignal,
  failed?: (task: PhisPaymentRecordTask, error: unknown) => void): Promise<Parameters<typeof finishPhisPaymentRecordTask>[2]> {
  try {
    const payment = await readPhisPayment(pool, task.siteId, task.paymentId);
    if (!payment) return { state: "failed", error: "The payment of this task is gone." };
    const result = await recordTax({ task, payment, signal });
    return result === "done" ? { state: "done" } : phisPaymentRecordRetry(task, false, null);
  } catch (error) {
    failed?.(task, error);
    if (error instanceof PhisPaymentTaxRefusal) return { state: "failed", error: `${error.code}: ${error.message}` };
    return phisPaymentRecordRetry(task, false, error instanceof Error ? error.message : String(error));
  }
}
