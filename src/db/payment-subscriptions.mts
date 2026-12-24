import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { PhisBillingDocumentFlag } from "@phis/contracts/billing";
import type { PhisPaymentChangedEventFacts, PhisPaymentPricing, PhisPaymentSubscriptionChange, PhisPaymentSubscriptionPeriod } from "@phis/contracts/payments";
import { PhisPaymentSubscriptionFlag } from "@phis/contracts/payments";
import { PHIS_PAYMENT_LEASE_SECONDS } from "../lib/constants/payments.ts";
import { phisUuidParam } from "./uuid-param.mts";
import { announceSubscriptionEntitlements } from "./entitlements.mts";
import type { PhisPaymentScope, PhisStoredPaymentSubscription, PhisStoredPaymentSubscriptionChange } from "../lib/payments/types.ts";

type Db = Pick<PoolClient, "query">;
type SubscriptionRow = {
  site_id: number; consumer_addon_id: string; record: PhisStoredPaymentSubscription["record"]; request: Record<string, unknown>;
  anchor_at: Date | null; term_first_index: number; lease_token: string | null;
};
function fromRow(row: SubscriptionRow): PhisStoredPaymentSubscription {
  return { siteId: row.site_id, consumerAddonId: row.consumer_addon_id, record: row.record, request: row.request,
    anchorAt: row.anchor_at?.toISOString() ?? null, termFirstIndex: row.term_first_index, leaseToken: row.lease_token };
}

/** The moment of a requested period a `payment.changed` of the subscription is about. */
export type PhisPaymentSubscriptionMoment = Extract<PhisPaymentChangedEventFacts["subject"], { kind: "subscription" }>["moment"];

/** Bits of `payment_subscription_periods.moments`: which moments of a requested period were said, each once. */
export const PHIS_PAYMENT_PERIOD_MOMENT_FLAG = {
  requested: 1 << 0,
  reminder: 1 << 1,
  due: 1 << 2,
  "grace-ending": 1 << 3,
} as const satisfies Record<NonNullable<PhisPaymentSubscriptionMoment>, number>;

export type PhisStoredPaymentSubscriptionPeriod = {
  record: PhisPaymentSubscriptionPeriod;
  /** How many charges the schedule has made for this period; a customer's own payment is not one. */
  attempts: number;
  /** `PHIS_PAYMENT_PERIOD_MOMENT_FLAG`: the moments already said (under `invoice`: passed, unsaid). */
  moments: number;
  /**
   * Under `automatic`, the charges that could not be made at all, never the payer's side: on how many days
   * (UTC) since the last real attempt and the last of them, and how many for the period in all. Above 0 in all,
   * the grace was moved on once.
   */
  unavailableDays: number;
  unavailableOn: string | null;
  unavailableAttempts: number;
  /** When the schedule's latest charge was made; the next retry is the first day of the policy after it. Kept in the stored document. */
  attemptedAt?: string;
  /** The one before it, taken up again where the latest charge turns out not to have been made. Kept there too. */
  previousAttemptedAt?: string;
  /** Under `invoice`, the consumer's idempotency key of the `settlePeriodByDocument` that settled it; `null` otherwise. */
  settlementKey: string | null;
  /**
   * The pricing the period is charged by where Core charges it, as the terms stood when it was opened. Kept in
   * the stored document beside the record, never part of what a consumer reads.
   */
  pricing?: PhisPaymentPricing;
};

/** Also serializes a first create, before there is a row to lock. */
export async function findPhisPaymentSubscriptionIdempotency(db: Db, scope: PhisPaymentScope, key: string): Promise<PhisStoredPaymentSubscription | null> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["payment-subscription", scope.siteId, scope.consumerAddonId, key])]);
  const { rows } = await db.query<SubscriptionRow>(`SELECT * FROM phis.payment_subscriptions
    WHERE site_id = $1 AND consumer_addon_id = $2 AND idempotency_key = $3`, [scope.siteId, scope.consumerAddonId, key]);
  return rows[0] ? fromRow(rows[0]) : null;
}

/** False when the consumer already has a subscription under this reference that has not ended. */
export async function insertPhisPaymentSubscription(db: Db, subscription: PhisStoredPaymentSubscription, idempotencyKey: string): Promise<boolean> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [JSON.stringify(["payment-subscription-reference", subscription.siteId, subscription.consumerAddonId, subscription.record.reference])]);
  const live = await db.query(`SELECT 1 FROM phis.payment_subscriptions WHERE site_id = $1 AND consumer_addon_id = $2
    AND record->>'reference' = $3 AND record->>'status' <> 'canceled' LIMIT 1`,
    [subscription.siteId, subscription.consumerAddonId, subscription.record.reference]);
  if (live.rowCount) return false;
  await db.query(`INSERT INTO phis.payment_subscriptions (id, site_id, consumer_addon_id, profile_key, idempotency_key, request, record)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)`,
    [subscription.record.id, subscription.siteId, subscription.consumerAddonId, subscription.record.profileKey, idempotencyKey,
      JSON.stringify(subscription.request), JSON.stringify(subscription.record)]);
  return true;
}

export async function readPhisPaymentSubscription(db: Db, siteId: number, id: string, consumerAddonId: string | null = null, lock = false): Promise<PhisStoredPaymentSubscription | null> {
  const { rows } = await db.query<SubscriptionRow>(`SELECT * FROM phis.payment_subscriptions WHERE site_id = $1 AND id = $2::uuid
    AND ($3::text IS NULL OR consumer_addon_id = $3) ${lock ? "FOR UPDATE" : ""}`, [siteId, phisUuidParam(id), consumerAddonId]);
  return rows[0] ? fromRow(rows[0]) : null;
}

/**
 * Writes the record and says so to the consumer. The lease is left alone: it belongs to the scheduler
 * run that holds it, and a payment's outcome arriving in the middle of that run must not end it.
 */
export async function writePhisPaymentSubscription(
  db: Db,
  subscription: PhisStoredPaymentSubscription,
  periodIndex: number | null,
  /** The Add-ons that listen for `entitlement.changed`, read only when an entry follows this subscription. */
  entitlementListeners: () => readonly string[] = () => [],
  /** The change and the moment of a requested period this fact is about, where it is about one. */
  fact: { changeId?: string | null; moment?: PhisPaymentSubscriptionMoment } = {},
) {
  const before = (await db.query<{ record: PhisStoredPaymentSubscription["record"] }>(
    `SELECT record FROM phis.payment_subscriptions WHERE id = $1`, [subscription.record.id])).rows[0]?.record;
  await db.query(`UPDATE phis.payment_subscriptions SET record = $2::jsonb, anchor_at = $3, term_first_index = $4, next_charge_at = $5, updated_at = NOW() WHERE id = $1`,
    [subscription.record.id, JSON.stringify(subscription.record), subscription.anchorAt, subscription.termFirstIndex, subscription.record.nextChargeAt]);
  await db.query(`INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, subscription_id, payload)
    VALUES ($1, $2, 'payment.changed', 'subscription', $3, $4::jsonb)`,
    [subscription.siteId, subscription.consumerAddonId, subscription.record.id, JSON.stringify({ subscriptionId: subscription.record.id,
      reference: subscription.record.reference, version: subscription.record.version, periodIndex,
      changeId: fact.changeId ?? null, moment: fact.moment ?? null })]);
  /*
   * What an entitlement entry that follows the subscription answers depends on its latest paid period, on
   * whether it ended, and -- for `Renews` -- on whether it is cancelled at its period end. When any of them
   * moved, the entries owe their event; nothing of payments changes.
   */
  const ended = (record: PhisStoredPaymentSubscription["record"] | undefined) => record?.status === "canceled" || (record?.endedAt ?? null) !== null;
  const cancelling = (record: PhisStoredPaymentSubscription["record"] | undefined) => ((record?.flags ?? 0) & PhisPaymentSubscriptionFlag.CancelAtPeriodEnd) !== 0;
  if (before?.period?.endsAt !== subscription.record.period?.endsAt || ended(before) !== ended(subscription.record)
    || before?.graceDays !== subscription.record.graceDays || cancelling(before) !== cancelling(subscription.record)) {
    await announceSubscriptionEntitlements(db, { siteId: subscription.siteId, subscriptionId: subscription.record.id, listeners: entitlementListeners });
  }
}

/** The Site's running subscriptions Core could not even try to charge (`ChargeUnavailable`): what Accounting is told. */
export async function countPhisPaymentSubscriptionsUnchargeable(db: Db, siteId: number): Promise<number> {
  const { rows } = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM phis.payment_subscriptions
    WHERE site_id = $1 AND record->>'status' <> 'canceled' AND (COALESCE((record->>'flags')::int, 0) & ${PhisPaymentSubscriptionFlag.ChargeUnavailable}) <> 0`, [siteId]);
  return rows[0]!.count;
}

/** Whether a subscription that has not ended is charged to this stored method. */
export async function isPhisPaymentStoredMethodInUse(db: Db, storedMethodId: string): Promise<boolean> {
  const { rowCount } = await db.query(`SELECT 1 FROM phis.payment_subscriptions
    WHERE record->>'storedMethodId' = $1 AND record->>'status' <> 'canceled' LIMIT 1`, [storedMethodId]);
  return (rowCount ?? 0) > 0;
}

/**
 * Moves the payer's subscriptions from stored methods a Provider has replaced onto the one that replaced
 * them, where the Provider keeps one per payer. Returns what was moved, for the caller to say so.
 */
export async function listPhisPaymentSubscriptionsOnMethod(db: Db, storedMethodId: string): Promise<PhisStoredPaymentSubscription[]> {
  return (await db.query<SubscriptionRow>(`SELECT * FROM phis.payment_subscriptions
    WHERE record->>'storedMethodId' = $1 AND record->>'status' <> 'canceled' ORDER BY created_at, id FOR UPDATE`, [storedMethodId])).rows.map(fromRow);
}

/** Creates the period where it does not exist yet; the key is what makes it exist once. */
export async function ensurePhisPaymentSubscriptionPeriod(db: Db, period: PhisPaymentSubscriptionPeriod, pricing?: PhisPaymentPricing): Promise<PhisStoredPaymentSubscriptionPeriod> {
  await db.query(`INSERT INTO phis.payment_subscription_periods (subscription_id, period_index, record)
    VALUES ($1, $2, $3::jsonb) ON CONFLICT (subscription_id, period_index) DO NOTHING`, [period.subscriptionId, period.index, JSON.stringify({ ...period, pricing })]);
  return (await readPhisPaymentSubscriptionPeriod(db, period.subscriptionId, period.index, true))!;
}

type PeriodDocument = PhisPaymentSubscriptionPeriod & { pricing?: PhisPaymentPricing; attemptedAt?: string; previousAttemptedAt?: string };
type PeriodRow = { record: PeriodDocument; attempts: number; moments: number; settlement_key: string | null;
  unavailable_days: number; unavailable_on: string | null; unavailable_attempts: number };
const PERIOD_COLUMNS = `record, attempts, moments, settlement_key, unavailable_days, to_char(unavailable_on, 'YYYY-MM-DD') AS unavailable_on, unavailable_attempts`;
function periodFromRow(row: PeriodRow): PhisStoredPaymentSubscriptionPeriod {
  const { pricing, attemptedAt, previousAttemptedAt, ...record } = row.record;
  return { record, attempts: row.attempts, moments: row.moments, settlementKey: row.settlement_key, unavailableDays: row.unavailable_days,
    unavailableOn: row.unavailable_on, unavailableAttempts: row.unavailable_attempts, ...(pricing ? { pricing } : {}), ...(attemptedAt ? { attemptedAt } : {}),
    ...(previousAttemptedAt ? { previousAttemptedAt } : {}) };
}

export async function readPhisPaymentSubscriptionPeriod(db: Db, subscriptionId: string, index: number, lock = false): Promise<PhisStoredPaymentSubscriptionPeriod | null> {
  const { rows } = await db.query<PeriodRow>(`SELECT ${PERIOD_COLUMNS} FROM phis.payment_subscription_periods
    WHERE subscription_id = $1::uuid AND period_index = $2 ${lock ? "FOR UPDATE" : ""}`, [phisUuidParam(subscriptionId), index]);
  return rows[0] ? periodFromRow(rows[0]) : null;
}

/** The period a `settlePeriodByDocument` with this key settled, for its idempotency; `null` where none did. */
export async function findPhisPaymentSubscriptionPeriodBySettlementKey(db: Db, subscriptionId: string, key: string): Promise<PhisStoredPaymentSubscriptionPeriod | null> {
  const { rows } = await db.query<PeriodRow>(`SELECT ${PERIOD_COLUMNS} FROM phis.payment_subscription_periods
    WHERE subscription_id = $1::uuid AND settlement_key = $2`, [phisUuidParam(subscriptionId), key]);
  return rows[0] ? periodFromRow(rows[0]) : null;
}

export async function listPhisPaymentSubscriptionPeriods(db: Db, subscriptionId: string): Promise<PhisPaymentSubscriptionPeriod[]> {
  return (await db.query<PeriodRow>(`SELECT ${PERIOD_COLUMNS} FROM phis.payment_subscription_periods
    WHERE subscription_id = $1::uuid ORDER BY period_index DESC LIMIT 500`, [phisUuidParam(subscriptionId)])).rows.map(row => periodFromRow(row).record);
}

export async function writePhisPaymentSubscriptionPeriod(db: Db, period: PhisStoredPaymentSubscriptionPeriod) {
  await db.query(`UPDATE phis.payment_subscription_periods SET record = $3::jsonb, attempts = $4, moments = $5, settlement_key = $6,
      unavailable_days = $7, unavailable_on = $8::date, unavailable_attempts = $9
    WHERE subscription_id = $1 AND period_index = $2`,
    [period.record.subscriptionId, period.record.index, JSON.stringify({ ...period.record, pricing: period.pricing, attemptedAt: period.attemptedAt,
      previousAttemptedAt: period.previousAttemptedAt }), period.attempts,
      period.moments, period.settlementKey, period.unavailableDays ?? 0, period.unavailableOn ?? null, period.unavailableAttempts ?? 0]);
}

const DAY_MS = 86_400_000;
/** An invoice credit notes took off in full (`PhisBillingDocumentFlag.Credited`): it asks for nothing any more. */
const PHIS_BILLING_DOCUMENT_CREDITED = PhisBillingDocumentFlag.Credited;

/**
 * Under `invoice`: links a subscription period to the invoice of `billing:v1` that asks for it -- the newest
 * `available` merchant invoice naming that subscription and period (`PhisBillingDocument.subscription`) that
 * is not fully credited -- as its `documentId`, and counts the period's grace from that invoice's due date
 * (`due_at`; the period's start where it states none). Without such an invoice the period has no document and
 * its grace counts from its start, as before one was issued.
 *
 * The hook of `billing:v1`: called in the transaction that changes such an invoice -- it became available
 * (`attachFile`, or `issue` where it is available at once), was voided, or a credit note credited it in full --
 * for the subscription and period it names. Only an `open` period of a subscription under `invoice` that has
 * not ended is linked; a paid one keeps the invoice that paid it. Answers whether anything moved. A move owes
 * `payment.changed` (the subscription's facts, the period's index) to the consumer, sends the schedule to look
 * at the period at its next run, and owes `entitlement.changed` for the bound entries, whose grace moved.
 */
export async function syncPhisPaymentSubscriptionPeriodDocument(db: Db, input: {
  siteId: number;
  subscriptionId: string;
  periodIndex: number;
  entitlementListeners: () => readonly string[];
}): Promise<boolean> {
  const subscription = await readPhisPaymentSubscription(db, input.siteId, input.subscriptionId, null, true);
  if (!subscription || subscription.record.collection.mode !== "invoice" || subscription.record.status === "canceled") return false;
  const period = await readPhisPaymentSubscriptionPeriod(db, subscription.record.id, input.periodIndex, true);
  if (!period || period.record.status !== "open") return false;
  const { rows } = await db.query<{ id: string; due_at: Date | null }>(`SELECT d.id::text AS id, d.due_at FROM phis.billing_documents d
    WHERE d.site_id = $1 AND d.subscription_id = $2::uuid AND d.period_index = $3 AND d.kind = 'invoice' AND d.source_kind = 'addon'
      AND d.status = 'available' AND (d.flags & ${PHIS_BILLING_DOCUMENT_CREDITED}) = 0 AND d.currency = $4
    ORDER BY d.issued_at DESC, d.id DESC LIMIT 1`, [input.siteId, subscription.record.id, period.record.index, period.record.amount.currency]);
  const invoice = rows[0] ?? null;
  const dueAt = invoice?.due_at ?? new Date(period.record.startsAt);
  const documentId = invoice?.id ?? null;
  const graceEndsAt = new Date(dueAt.getTime() + subscription.record.graceDays * DAY_MS).toISOString();
  if (period.record.documentId === documentId && period.record.graceEndsAt === graceEndsAt) return false;
  Object.assign(period.record, { documentId, graceEndsAt });
  await writePhisPaymentSubscriptionPeriod(db, period);
  // The schedule judges the period anew -- overdue, grace ended -- at its next run, and puts itself off from there.
  subscription.record.nextChargeAt = new Date().toISOString();
  subscription.record.version += 1;
  await writePhisPaymentSubscription(db, subscription, period.record.index, input.entitlementListeners);
  await announceSubscriptionEntitlements(db, { siteId: input.siteId, subscriptionId: subscription.record.id, listeners: input.entitlementListeners });
  return true;
}

/**
 * The subscriptions the schedule owes something now, each taken under a lease so that a second run
 * leaves them alone. `SKIP LOCKED` keeps two instances from waiting on each other for the same rows.
 */
export async function claimDuePhisPaymentSubscriptions(db: Db, limit: number): Promise<(PhisStoredPaymentSubscription & { siteKey: string })[]> {
  const token = randomUUID();
  const { rows } = await db.query<SubscriptionRow & { site_key: string }>(`UPDATE phis.payment_subscriptions s
    SET lease_token = $1, lease_until = NOW() + make_interval(secs => $2)
    FROM phis.sites site
    WHERE site.id = s.site_id AND s.id IN (
      SELECT id FROM phis.payment_subscriptions
      WHERE next_charge_at IS NOT NULL AND next_charge_at <= NOW() AND (lease_until IS NULL OR lease_until <= NOW())
      ORDER BY next_charge_at, id LIMIT $3 FOR UPDATE SKIP LOCKED)
    RETURNING s.*, site.key AS site_key`, [token, PHIS_PAYMENT_LEASE_SECONDS, limit]);
  return rows.map(row => ({ ...fromRow(row), siteKey: row.site_key }));
}

export async function releasePhisPaymentSubscription(db: Db, id: string, leaseToken: string) {
  await db.query("UPDATE phis.payment_subscriptions SET lease_token = NULL, lease_until = NULL WHERE id = $1 AND lease_token = $2", [id, leaseToken]);
}

/**
 * Puts off the schedule's next look at a subscription without changing anything a consumer reads: for a
 * run that could not act and has nothing to report.
 */
export async function postponePhisPaymentSubscription(db: Db, id: string, until: Date) {
  await db.query(`UPDATE phis.payment_subscriptions SET next_charge_at = $2, record = jsonb_set(record, '{nextChargeAt}', to_jsonb($3::text))
    WHERE id = $1 AND next_charge_at IS NOT NULL AND next_charge_at < $2`, [id, until, until.toISOString()]);
}

type ChangeRow = { site_id: number; consumer_addon_id: string; record: PhisPaymentSubscriptionChange; request: Record<string, unknown> };
const changeFromRow = (row: ChangeRow): PhisStoredPaymentSubscriptionChange =>
  ({ siteId: row.site_id, consumerAddonId: row.consumer_addon_id, record: row.record, request: row.request });

/** Also serializes a first change request, before there is a row to lock. */
export async function findPhisPaymentSubscriptionChangeIdempotency(db: Db, scope: PhisPaymentScope, key: string): Promise<PhisStoredPaymentSubscriptionChange | null> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["payment-subscription-change", scope.siteId, scope.consumerAddonId, key])]);
  const { rows } = await db.query<ChangeRow>(`SELECT * FROM phis.payment_subscription_changes
    WHERE site_id = $1 AND consumer_addon_id = $2 AND idempotency_key = $3`, [scope.siteId, scope.consumerAddonId, key]);
  return rows[0] ? changeFromRow(rows[0]) : null;
}

/** False where the subscription already has a change by this reference. */
export async function insertPhisPaymentSubscriptionChange(db: Db, change: PhisStoredPaymentSubscriptionChange, idempotencyKey: string): Promise<boolean> {
  const { rowCount } = await db.query(`INSERT INTO phis.payment_subscription_changes (id, site_id, consumer_addon_id, subscription_id, reference, idempotency_key, payment_id, request, record)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb) ON CONFLICT (subscription_id, reference) DO NOTHING`,
    [change.record.id, change.siteId, change.consumerAddonId, change.record.subscriptionId, change.record.reference, idempotencyKey,
      change.record.paymentId, JSON.stringify(change.request), JSON.stringify(change.record)]);
  return (rowCount ?? 0) > 0;
}

export async function writePhisPaymentSubscriptionChange(db: Db, change: PhisStoredPaymentSubscriptionChange) {
  await db.query("UPDATE phis.payment_subscription_changes SET record = $2::jsonb, payment_id = $3, updated_at = NOW() WHERE id = $1",
    [change.record.id, JSON.stringify(change.record), change.record.paymentId]);
}

export async function readPhisPaymentSubscriptionChange(db: Db, subscriptionId: string, changeId: string, lock = false): Promise<PhisStoredPaymentSubscriptionChange | null> {
  const { rows } = await db.query<ChangeRow>(`SELECT * FROM phis.payment_subscription_changes WHERE subscription_id = $1::uuid AND id = $2::uuid
    ${lock ? "FOR UPDATE" : ""}`, [phisUuidParam(subscriptionId), phisUuidParam(changeId)]);
  return rows[0] ? changeFromRow(rows[0]) : null;
}

/** The change a payment of `due` belongs to; `null` for every other payment. */
export async function findPhisPaymentSubscriptionChangeByPayment(db: Db, paymentId: string, lock = false): Promise<PhisStoredPaymentSubscriptionChange | null> {
  const { rows } = await db.query<ChangeRow>(`SELECT * FROM phis.payment_subscription_changes WHERE payment_id = $1 ${lock ? "FOR UPDATE" : ""}`, [paymentId]);
  return rows[0] ? changeFromRow(rows[0]) : null;
}

/** Newest first; a subscription changes seldom, so the bound is generous. */
export async function listPhisPaymentSubscriptionChanges(db: Db, subscriptionId: string): Promise<PhisPaymentSubscriptionChange[]> {
  return (await db.query<{ record: PhisPaymentSubscriptionChange }>(`SELECT record FROM phis.payment_subscription_changes
    WHERE subscription_id = $1::uuid ORDER BY created_at DESC, id DESC LIMIT 500`, [phisUuidParam(subscriptionId)])).rows.map(row => row.record);
}
