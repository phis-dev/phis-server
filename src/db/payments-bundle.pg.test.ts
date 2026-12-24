import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PhisPaymentCurrencyFeatureFlag, PhisPaymentFlag, PhisPaymentSubscriptionFlag, type PhisPaymentCollection, type PhisPaymentPricing,
  type PhisPaymentProviderSettlement, type PhisPaymentSubscription,
} from "@phis/contracts/payments";
import { PhisPaymentEngine } from "@/lib/payments/engine";
import { notifyPhisPaymentAccounting } from "@/lib/payments/notice";
import { collectPhisPaymentRecords } from "@/lib/payments/records";
import { buildPhisPaymentNotificationsCapability, buildPhisPaymentsCapability } from "@/lib/payments/runtime";
import { logRuntimeEvent } from "@/lib/log";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";
import type { PhisPaymentAccountingNotice } from "@/lib/payments/types";
import { listPhisPaymentRefunds, readPhisPaymentProfile, recordPhisPaymentProfileFeatures, setPhisPaymentProfileEnabled, writePhisPaymentProfile } from "./payments.mts";
import { retryPhisPaymentRecordTasks } from "./payment-records.mts";
import { settlePhisPaymentRefund } from "@/lib/payments/refund-settle";
import { closePhiTestPool, createPhiTestSite, createPhiTestUser, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";
import { StoringProvider } from "../../test/pg/payment-storing-provider";
import { PHIS_NOTICE_CORE_PROVIDER_ID, listOpenPhisNoticesOfTopic } from "./thread-notices";
import { TEST_CURRENCY_FEATURES } from "../../test/payment-features";

/**
 * The scenarios of the 0.18 contract bundle (section 3) that concern payments: a charge lost on the way, a
 * dispute, a refund that fails later, a payment a code brought to nothing, a notification of a payment Core
 * does not have, a subscription that cannot be charged, and two partial refunds. The clock of the schedule is
 * stated; the age of a command is read from its reservation, which the tests move back.
 */
const providerBinding = vi.hoisted(() => ({ addonId: "@pgtest/bundle-provider", factory: null as null | (() => unknown) }));
vi.mock("@/lib/addons/services.ts", () => ({ resolvePhisServiceProvider: async () => ({ addonId: providerBinding.addonId, factory: providerBinding.factory }) }));
vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));
vi.mock("@/lib/log", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/log")>()), logRuntimeEvent: vi.fn() }));
const CONSUMER = "@pgtest/bundle-consumer";
const OBSERVER = "@pgtest/bundle-observer";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MONTH = { unit: "month", count: 1 } as const;
const FINAL: PhisPaymentPricing = { basis: "final", tax: "none" };
const LINES = [{ reference: "plan", description: "Plan", quantity: 1, unitMinor: "2000", taxCategory: "general" as const, providerTaxCodes: null, product: null, payee: null }];
const CODED: PhisPaymentPricing = { basis: "net", tax: "none", lineItems: LINES, shipping: null, discounts: [], promotionCodes: "provider", customer: null };

describe("the payments of the 0.18 contract bundle", () => {
  let site: PhiTestSite;
  const remote = new StoringProvider();
  let notices: PhisPaymentAccountingNotice[] = [];

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("bundle");
    providerBinding.factory = () => remote;
    for (const addon of [providerBinding.addonId, CONSUMER, OBSERVER]) await pool.query(`INSERT INTO phis.server_addons
      (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
      VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);
    const policy = { requires: [], jobs: [], events: [] };
    const profile = await writePhisPaymentProfile(pool, site.id, providerBinding.addonId, {
      key: "sandbox", providerKey: "@pgtest/bundle-provider/test", mode: "test", credentialReferences: {}, observers: [{ observerAddonId: OBSERVER }], grants: [
        { consumerAddonId: CONSUMER, operations: ["read", "create", "refresh", "refund", "cancel", "method-store", "method-read", "subscription-read", "subscription-create",
          "subscription-cancel", "subscription-change", "settlement-read"],
        merchantActions: { capture: policy, cancel: policy, refund: policy, subscriptionEnd: policy, subscriptionPrice: policy } },
      ],
    }, false);
    await recordPhisPaymentProfileFeatures(pool, profile, "acct_stored", "test", "CHF", []);
    await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "sandbox"))!, true);
  });
  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    // Fixture-only teardown; the product deliberately exposes no financial purge.
    for (const table of ["addon_event_outbox", "payment_record_tasks", "payment_settlements", "payment_notification_receipts", "payment_subscription_changes"]) {
      await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
    }
    await pool.query("DELETE FROM phis.payment_subscription_periods WHERE subscription_id IN (SELECT id FROM phis.payment_subscriptions WHERE site_id = $1)", [site.id]);
    await pool.query("DELETE FROM phis.payment_subscriptions WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.payment_refunds WHERE payment_id IN (SELECT id FROM phis.payments WHERE site_id = $1)", [site.id]);
    await pool.query("DELETE FROM phis.payment_operations WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.payment_stored_methods WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.payments WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.payment_profiles WHERE site_id = $1", [site.id]);
    for (const addon of [providerBinding.addonId, CONSUMER, OBSERVER]) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await dropPhiTestSites(); await closePhiTestPool();
  });
  beforeEach(() => { remote.next = "paid"; remote.charges = []; remote.recoveries = []; remote.absent = false; remote.currency = TEST_CURRENCY_FEATURES; notices = []; });

  async function service(consumerAddonId = CONSUMER) {
    return new PhisPaymentEngine({ pool: await requirePhiTestDatabase(), scope: { siteId: site.id, siteKey: site.key, consumerAddonId },
      signal: new AbortController().signal, publicBaseUrl: async () => `https://${site.key}.invalid`, resolveProvider: async () => remote,
      merchantAuthorized: async () => true, billingStaff: async () => true, accountingNotice: async notice => { notices.push(notice); } });
  }
  const terms = (minor: string, pricing: PhisPaymentPricing = FINAL) => ({ amount: { currency: "CHF", minor }, pricing, description: "Plan" });
  function agreement(overrides = {}) {
    return { profileKey: "sandbox", reference: `sub-${randomUUID()}`, idempotencyKey: randomUUID(), payerReference: `payer-${randomUUID()}`, interval: MONTH,
      recurring: terms("2000"), first: terms("2000"),
      collection: { mode: "automatic", dunning: { retryAfterDays: [3, 5, 7], unavailableDays: 14 } } as PhisPaymentCollection, graceDays: 7,
      methodKey: "card" as string | null, checkoutKind: "redirect" as const, returnPath: "/return", ...overrides };
  }
  async function running() {
    const api = await service();
    const created = await api.createSubscription(agreement());
    remote.customerPays(created.payment!.payment.id);
    await api.refresh(created.payment!.payment.id);
    const subscription = (await api.getSubscription(created.subscription.id))!;
    return { api, id: subscription.id, due: Date.parse(subscription.period!.endsAt) };
  }
  const read = async (api: PhisPaymentEngine, id: string) => (await api.getSubscription(id)) as PhisPaymentSubscription;
  const open = async (api: PhisPaymentEngine, id: string) => (await api.listSubscriptionPeriods(id))[0]!;
  const at = (ms: number) => new Date(ms);
  /** A one-off payment of CHF 100 the customer has made. */
  async function paid(overrides: { pricing?: PhisPaymentPricing; minor?: string } = {}) {
    const api = await service();
    const created = await api.create({ profileKey: "sandbox", reference: `order-${randomUUID()}`, idempotencyKey: randomUUID(), amount: { currency: "CHF", minor: overrides.minor ?? "10000" },
      pricing: overrides.pricing ?? FINAL, description: "Order", captureMode: "automatic", methodKey: "card", checkoutKind: "redirect", returnPath: "/return" });
    remote.customerPays(created.payment.id);
    await api.refresh(created.payment.id);
    return { api, id: created.payment.id };
  }
  const tasks = async (paymentId: string) => (await (await requirePhiTestDatabase()).query<{ kind: string; refund_id: string | null; state: string }>(
    "SELECT kind, refund_id::text, state FROM phis.payment_record_tasks WHERE payment_id = $1 ORDER BY id", [paymentId])).rows;
  const collect = async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query("UPDATE phis.payment_record_tasks SET next_attempt_at = NOW() WHERE site_id = $1", [site.id]);
    await collectPhisPaymentRecords({ pool, signal: new AbortController().signal, resolveProvider: async () => remote });
  };

  describe("(a) a charge lost between Core and the Provider", () => {
    it("stays unknown while young, then counts as not made, and is charged once under a new key", async () => {
      const { api, id, due } = await running();
      remote.next = "lost";
      await api.advanceSubscription(id, at(due + 1_000));
      const period = await open(api, id);
      const lost = period.paymentIds[0]!;
      expect((await api.get(lost))!.flags).toBe(PhisPaymentFlag.ReconciliationRequired);

      // Five minutes on the Provider lists nothing, but the command is too young to conclude from that.
      remote.absent = true;
      await api.advanceSubscription(id, at(due + 5 * 60_000));
      expect(remote.recoveries).toHaveLength(1);
      expect((await api.get(lost))).toMatchObject({ status: "created", flags: PhisPaymentFlag.ReconciliationRequired });

      const pool = await requirePhiTestDatabase();
      await pool.query("UPDATE phis.payment_operations SET first_possible_submission_at = NOW() - INTERVAL '11 minutes' WHERE payment_id = $1", [lost]);
      await api.advanceSubscription(id, at(due + HOUR + 5 * 60_000 + 1_000));
      expect(await api.get(lost)).toMatchObject({ status: "failed", flags: 0 });
      // Not the payer's: no attempt used, the grace moved on by the fourteen days, nothing said yet.
      const subscription = await read(api, id);
      expect(subscription).toMatchObject({ status: "active", flags: 0 });
      expect((await open(api, id)).graceEndsAt).toBe(new Date(due + 21 * DAY).toISOString());
      expect((await pool.query("SELECT attempts, unavailable_days, unavailable_attempts FROM phis.payment_subscription_periods WHERE subscription_id = $1 AND period_index = 1", [id])).rows[0])
        .toEqual({ attempts: 0, unavailable_days: 1, unavailable_attempts: 1 });

      remote.absent = false;
      await api.advanceSubscription(id, at(due + 2 * HOUR + 10 * 60_000));
      expect(await read(api, id)).toMatchObject({ status: "active", period: { index: 1, startsAt: new Date(due).toISOString() } });
      expect(remote.charges).toHaveLength(2);
      expect((await pool.query<{ key: string }>(`SELECT idempotency_key AS key FROM phis.payment_operations WHERE payment_id = (SELECT id FROM phis.payments WHERE record->>'subscriptionId' = $1
        AND record->>'status' = 'captured' AND record->>'periodIndex' = '1')`, [id])).rows[0]!.key).toBe(`subscription:${id}:1:2`);
    });

    it("finds a charge that did arrive", async () => {
      const { api, id, due } = await running();
      remote.next = "unknown";
      await api.advanceSubscription(id, at(due + 1_000));
      await api.advanceSubscription(id, at(due + 5 * 60_000));
      expect(await read(api, id)).toMatchObject({ status: "active", period: { index: 1 } });
      expect(remote.charges).toHaveLength(1);
      expect(Date.parse(remote.recoveries[0]!)).toBeLessThanOrEqual(Date.now());
    });
  });

  describe("(f) a subscription that cannot be charged", () => {
    it("moves the grace on once, says so on the second day, and recovers on the third", async () => {
      const { api, id, due } = await running();
      remote.next = "unavailable";
      await api.advanceSubscription(id, at(due + 1_000));
      expect(await read(api, id)).toMatchObject({ status: "active", flags: 0 });
      expect((await read(api, id)).nextChargeAt).toBe(new Date(due + 1_000 + HOUR).toISOString());
      expect((await open(api, id)).graceEndsAt).toBe(new Date(due + 21 * DAY).toISOString());

      remote.next = "unavailable";
      await api.advanceSubscription(id, at(due + DAY + 1_000));
      expect(await read(api, id)).toMatchObject({ status: "past_due", flags: PhisPaymentSubscriptionFlag.ChargeUnavailable });
      expect((await open(api, id)).graceEndsAt).toBe(new Date(due + 21 * DAY).toISOString());
      expect(notices).toEqual([{ kind: "subscription-charges" }]);

      await api.advanceSubscription(id, at(due + 2 * DAY + 1_000));
      expect(await read(api, id)).toMatchObject({ status: "active", flags: 0, period: { index: 1 } });
    });

    it("ends with its reason when it could not be charged until the extended grace ended", async () => {
      const { api, id, due } = await running();
      const pool = await requirePhiTestDatabase();
      // A profile switched off refuses before any payment is made.
      await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "sandbox"))!, false);
      try {
        for (const day of [0, 1, 2]) expect(await api.advanceSubscription(id, at(due + day * DAY + 1_000))).toHaveProperty("postponed");
        expect(await read(api, id)).toMatchObject({ status: "past_due", flags: PhisPaymentSubscriptionFlag.ChargeUnavailable });
        await api.advanceSubscription(id, at(due + 20 * DAY));
        expect((await read(api, id)).status).toBe("past_due");
        await api.advanceSubscription(id, at(due + 21 * DAY + 1_000));
      } finally {
        await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "sandbox"))!, true);
      }
      expect(await read(api, id)).toMatchObject({ status: "canceled", flags: PhisPaymentSubscriptionFlag.ChargeUnavailable });
      expect((await open(api, id)).status).toBe("failed");
      expect(remote.charges).toHaveLength(0);
    });

    it("is not ended by an outage of one day, even past the grace", async () => {
      const { api, id, due } = await running();
      remote.next = "unavailable";
      await api.advanceSubscription(id, at(due + 22 * DAY));
      expect(await read(api, id)).toMatchObject({ status: "active" });
      expect((await open(api, id)).status).toBe("open");
    });

    it("drops the retry days that passed before the first attempt the Provider answered", async () => {
      const { api, id, due } = await running();
      for (const day of [0, 1, 2]) { remote.next = "unavailable"; await api.advanceSubscription(id, at(due + day * DAY + 1_000)); }
      remote.next = "declined";
      await api.advanceSubscription(id, at(due + 6 * DAY));
      expect(await read(api, id)).toMatchObject({ status: "past_due", flags: 0, nextChargeAt: new Date(due + 7 * DAY).toISOString() });
      remote.charges = [];
      await api.advanceSubscription(id, at(due + 6 * DAY + HOUR));
      expect(remote.charges).toHaveLength(0);
      await api.advanceSubscription(id, at(due + 7 * DAY + 1_000));
      expect(remote.charges).toHaveLength(1);
    });

    /** A renewal declined at its start and on each retry day given: from here on the charges that are made count. */
    async function declined(days: readonly number[]) {
      const started = await running();
      for (const [attempt, day] of [0, ...days].entries()) {
        remote.next = "declined";
        await started.api.advanceSubscription(started.id, at(started.due + day * DAY + 1_000 + attempt));
      }
      expect(remote.charges).toHaveLength(days.length + 1);
      remote.charges = [];
      return started;
    }

    it("keeps every retry day after a decline owed while none of them can be charged", async () => {
      const { api, id, due } = await declined([]);
      for (const day of [3, 5, 7]) {
        remote.next = "unavailable";
        await api.advanceSubscription(id, at(due + day * DAY + 2_000));
        expect((await read(api, id)).nextChargeAt).toBe(new Date(due + day * DAY + 2_000 + HOUR).toISOString());
        // An hour on the same retry is asked for again, not the next day of the policy.
        remote.next = "unavailable";
        await api.advanceSubscription(id, at(due + day * DAY + 3_000 + HOUR));
      }
      expect(remote.charges).toHaveLength(6);
      expect(await read(api, id)).toMatchObject({ status: "past_due", flags: PhisPaymentSubscriptionFlag.ChargeUnavailable });
      expect((await open(api, id)).graceEndsAt).toBe(new Date(due + 21 * DAY).toISOString());
      await api.advanceSubscription(id, at(due + 8 * DAY));
      expect(await read(api, id)).toMatchObject({ status: "active", flags: 0, period: { index: 1 } });
    });

    it("is not ended by an hour's outage on the last retry day", async () => {
      const { api, id, due } = await declined([3, 5]);
      remote.next = "unavailable";
      await api.advanceSubscription(id, at(due + 7 * DAY + 2_000));
      expect(await read(api, id)).toMatchObject({ status: "past_due", nextChargeAt: new Date(due + 7 * DAY + 2_000 + HOUR).toISOString() });
      await api.advanceSubscription(id, at(due + 7 * DAY + 3_000 + HOUR));
      expect(remote.charges).toHaveLength(2);
      expect(await read(api, id)).toMatchObject({ status: "active", period: { index: 1 } });
    });

    it("ends after a decline only once it could not be charged until the extended grace ended", async () => {
      const { api, id, due } = await declined([3, 5]);
      for (const day of [7, 8, 20]) {
        remote.next = "unavailable";
        await api.advanceSubscription(id, at(due + day * DAY + 2_000));
        expect((await read(api, id)).status).toBe("past_due");
      }
      remote.next = "unavailable";
      await api.advanceSubscription(id, at(due + 21 * DAY + 2_000));
      expect(await read(api, id)).toMatchObject({ status: "canceled", flags: PhisPaymentSubscriptionFlag.ChargeUnavailable });
    });

    it("takes no promotion code on any term where it is charged automatically", async () => {
      const api = await service();
      await expect(api.createSubscription(agreement({ recurring: terms("2000", CODED) }))).rejects.toMatchObject({ code: "invalid_input" });
      const { id } = await running();
      await expect(api.changeSubscription({ subscriptionId: id, reference: "coded", idempotencyKey: randomUUID(), timing: "period-end",
        recurring: terms("2000", CODED), expectedDue: { currency: "CHF", minor: "0" }, checkout: null })).rejects.toMatchObject({ code: "invalid_input" });
    });

    it("does not end while a payment of the period is unresolved", async () => {
      const { api, id, due } = await running();
      remote.next = "lost";
      await api.advanceSubscription(id, at(due + 1_000));
      await api.advanceSubscription(id, at(due + 30 * DAY));
      expect(await read(api, id)).toMatchObject({ status: "active" });
      expect((await open(api, id)).status).toBe("open");
    });
  });

  describe("(b) a dispute", () => {
    const record = (patch: Partial<PhisPaymentProviderSettlement>): PhisPaymentProviderSettlement => ({ reference: `txn_${randomUUID()}`, kind: "capture",
      gross: { currency: "CHF", minor: "10000" }, settled: { currency: "CHF", minor: "10000" }, fee: { currency: "CHF", minor: "300" }, withheldTax: null,
      net: { currency: "CHF", minor: "9700" }, exchangeRate: null, availableAt: null, bookedAt: "2026-12-01T10:00:00.000Z", refund: null, ...patch });

    it("sets the bits, asks for the settlements again and tells Accounting", async () => {
      remote.currency = { ...TEST_CURRENCY_FEATURES, settlementCurrencies: ["CHF"], flags: PhisPaymentCurrencyFeatureFlag.SettlementRecords };
      const { api, id } = await paid();
      const captureRecord = record({});
      remote.settlements.set(id, { state: "complete", records: [captureRecord] });
      await collect();
      expect(await tasks(id)).toMatchObject([{ kind: "settlements", state: "done" }]);

      remote.states.get(id)!.dispute = "open";
      await api.refresh(id);
      expect((await api.get(id))!.flags).toBe(PhisPaymentFlag.Disputed);
      expect(notices).toMatchObject([{ kind: "dispute", paymentId: id, state: "open" }]);
      expect(await tasks(id)).toMatchObject([{ state: "pending" }]);
      const withdrawal = record({ kind: "dispute", settled: { currency: "CHF", minor: "-10000" }, fee: { currency: "CHF", minor: "1500" }, net: { currency: "CHF", minor: "-11500" } });
      remote.settlements.set(id, { state: "complete", records: [captureRecord, withdrawal] });
      await collect();

      remote.states.get(id)!.dispute = "lost";
      await api.refresh(id);
      expect((await api.get(id))!).toMatchObject({ flags: PhisPaymentFlag.DisputeLost, status: "captured", capturedMinor: "10000" });
      expect(notices.at(-1)).toMatchObject({ state: "lost" });

      remote.states.get(id)!.dispute = "won";
      await api.refresh(id);
      expect((await api.get(id))!.flags).toBe(0);
      expect(notices.at(-1)).toMatchObject({ state: "won" });
      remote.settlements.set(id, { state: "complete", records: [captureRecord, withdrawal, record({ kind: "dispute-returned", net: { currency: "CHF", minor: "10000" },
        fee: { currency: "CHF", minor: "0" } })] });
      await collect();
      expect((await api.listSettlements(id)).map(entry => entry.kind).sort()).toEqual(["capture", "dispute", "dispute-returned"]);
    });

    const usd = (minor: string) => ({ currency: "CHF", minor });
    const withdrawal = () => record({ kind: "dispute", settled: usd("-10000"), fee: usd("1500"), net: usd("-11500") });
    const returned = () => record({ kind: "dispute-returned", fee: usd("0"), net: usd("10000") });
    const settlementsDone = [{ kind: "settlements", state: "done" }];
    /** A captured payment whose capture is collected. */
    async function collected() {
      remote.currency = { ...TEST_CURRENCY_FEATURES, settlementCurrencies: ["CHF"], flags: PhisPaymentCurrencyFeatureFlag.SettlementRecords };
      const payment = await paid();
      const capture = record({});
      remote.settlements.set(payment.id, { state: "complete", records: [capture] });
      await collect();
      const says = async (dispute: "open" | "won" | "lost" | undefined) => {
        remote.states.get(payment.id)!.dispute = dispute;
        await payment.api.refresh(payment.id);
      };
      const books = (...records: PhisPaymentProviderSettlement[]) => remote.settlements.set(payment.id, { state: "complete", records: [capture, ...records] });
      const kinds = async () => (await payment.api.listSettlements(payment.id)).map(entry => entry.kind).sort();
      return { ...payment, says, books, kinds };
    }

    it("collects the movements of a dispute first seen as won", async () => {
      const { id, says, books, kinds, api } = await collected();
      books(withdrawal(), returned());
      await says("won");
      expect((await api.get(id))!.flags).toBe(0);
      expect(notices).toEqual([expect.objectContaining({ kind: "dispute", state: "won", previous: null })]);
      expect(await tasks(id)).toMatchObject([{ state: "pending" }]);
      await collect();
      expect(await kinds()).toEqual(["capture", "dispute", "dispute-returned"]);
    });

    it("tells a lost dispute won later, and the reverse", async () => {
      const { id, says, books, kinds, api } = await collected();
      const taken = withdrawal();
      books(taken);
      await says("lost");
      await collect();
      books(taken, returned());
      await says("won");
      expect((await api.get(id))!.flags).toBe(0);
      expect(notices.at(-1)).toMatchObject({ state: "won", previous: "lost" });
      expect(await tasks(id)).toMatchObject([{ state: "pending" }]);
      await collect();
      expect(await kinds()).toEqual(["capture", "dispute", "dispute-returned"]);
      await says("lost");
      expect(notices.at(-1)).toMatchObject({ state: "lost", previous: "won" });
      expect((await api.get(id))!.flags).toBe(PhisPaymentFlag.DisputeLost);
      // A Provider that states none any more leaves how it ended.
      await says(undefined);
      expect((await api.get(id))!.flags).toBe(PhisPaymentFlag.DisputeLost);
      expect(notices).toHaveLength(3);
    });

    it("collects an inquiry's withdrawal when it becomes a chargeback, and says nothing twice", async () => {
      const { id, says, books, kinds } = await collected();
      await says("open");
      await collect();
      expect(await tasks(id)).toMatchObject(settlementsDone);
      // Still open, the money withdrawn now.
      books(withdrawal());
      await says("open");
      expect(await tasks(id)).toMatchObject([{ state: "pending" }]);
      await collect();
      expect(await kinds()).toEqual(["capture", "dispute"]);
      await says("open");
      expect(await tasks(id)).toMatchObject(settlementsDone);
      expect(await tasks(id)).toHaveLength(1);
      expect(notices).toHaveLength(1);
    });

    it("writes a changed outcome and an unmatched refund to Accounting, each opened and closed at once", async () => {
      const paymentId = randomUUID(); const refund = randomUUID();
      await notifyPhisPaymentAccounting(site.id, { kind: "dispute", paymentId, reference: "order-2", state: "won", previous: "lost" });
      await notifyPhisPaymentAccounting(site.id, { kind: "refund-unmatched", paymentId, reference: "order-2", refund: { id: refund, amount: "CHF 20.00" },
        failed: [{ id: randomUUID(), amount: "CHF 30.00" }] });
      const pool = await requirePhiTestDatabase();
      expect((await pool.query("SELECT topic, topic_key FROM phis.thread_notices WHERE site_id = $1 AND topic_key = ANY($2::text[]) ORDER BY topic", [site.id, [paymentId, refund]])).rows)
        .toEqual([{ topic: "payment-dispute-changed", topic_key: paymentId }, { topic: "payment-refund-unmatched", topic_key: refund }]);
      for (const topic of ["payment-dispute-changed", "payment-refund-unmatched"]) {
        expect((await listOpenPhisNoticesOfTopic(pool, PHIS_NOTICE_CORE_PROVIDER_ID, topic)).filter(notice => notice.siteId === site.id)).toEqual([]);
      }
    });

    it("starts given-up settlement tasks of the Site again", async () => {
      remote.currency = { ...TEST_CURRENCY_FEATURES, settlementCurrencies: ["CHF"], flags: PhisPaymentCurrencyFeatureFlag.SettlementRecords };
      const pool = await requirePhiTestDatabase();
      const { api, id } = await paid();
      const other = await paid();
      // As a Provider that states no `kind` answers, until its 14 days are over.
      for (const payment of [id, other.id]) remote.settlements.set(payment, { state: "complete", records: [record({ kind: undefined })] });
      await pool.query("UPDATE phis.payment_record_tasks SET created_at = NOW() - INTERVAL '15 days' WHERE payment_id = ANY($1::uuid[])", [[id, other.id]]);
      await collect();
      expect([...await tasks(id), ...await tasks(other.id)]).toMatchObject([{ state: "failed" }, { state: "failed" }]);

      expect(await retryPhisPaymentRecordTasks(pool, site.id, "not-a-payment", "settlements")).toBe(0);
      expect(await retryPhisPaymentRecordTasks(pool, site.id, id, "settlements")).toBe(1);
      expect(await tasks(other.id)).toMatchObject([{ state: "failed" }]);
      expect(await retryPhisPaymentRecordTasks(pool, site.id, null, "settlements")).toBeGreaterThanOrEqual(1);
      for (const payment of [id, other.id]) remote.settlements.set(payment, { state: "complete", records: [record({})] });
      await collect();
      expect([...await tasks(id), ...await tasks(other.id)]).toMatchObject([{ state: "done" }, { state: "done" }]);
      expect(await api.listSettlements(id)).toHaveLength(1);
    });

    it("refuses a record whose kind and refund disagree", async () => {
      remote.currency = { ...TEST_CURRENCY_FEATURES, settlementCurrencies: ["CHF"], flags: PhisPaymentCurrencyFeatureFlag.SettlementRecords };
      const { api, id } = await paid();
      remote.settlements.set(id, { state: "complete", records: [record({ kind: "refund" })] });
      await collect();
      expect(await api.listSettlements(id)).toEqual([]);
    });
  });

  it("writes Accounting's notices: a dispute opened and closed, and the subscriptions that cannot be charged", async () => {
    const paymentId = randomUUID();
    const open = async (topic: string) => (await listOpenPhisNoticesOfTopic(await requirePhiTestDatabase(), PHIS_NOTICE_CORE_PROVIDER_ID, topic))
      .filter(notice => notice.siteId === site.id);
    await notifyPhisPaymentAccounting(site.id, { kind: "dispute", paymentId, reference: "order-1", state: "open", previous: null });
    expect(await open("payment-disputed")).toMatchObject([{ key: paymentId }]);
    await notifyPhisPaymentAccounting(site.id, { kind: "dispute", paymentId, reference: "order-1", state: "lost", previous: "open" });
    expect(await open("payment-disputed")).toEqual([]);
    const { api, id, due } = await running();
    for (const day of [0, 1]) { remote.next = "unavailable"; await api.advanceSubscription(id, at(due + day * DAY + 1_000)); }
    await notifyPhisPaymentAccounting(site.id, { kind: "subscription-charges" });
    expect(await open("subscription-charges-unavailable")).toMatchObject([{ params: { waiting: expect.stringMatching(/^[1-9]/) } }]);
    await api.cancelSubscription({ subscriptionId: id, at: "now" });
  });

  describe("(c) and (g) refunds", () => {
    it("lists two partial refunds oldest first, with the consumer's keys, and hides them from an observer", async () => {
      const { api, id } = await paid();
      const first = { paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Return" };
      const one = await api.refund(first);
      expect((await api.refund(first)).refund!.id).toBe(one.refund!.id);
      const two = await api.refund({ ...first, idempotencyKey: randomUUID() });
      const listed = await api.listRefunds(id);
      expect(listed.map(refund => refund.id)).toEqual([one.refund!.id, two.refund!.id]);
      expect(listed[0]).toMatchObject({ status: "succeeded", idempotencyKey: first.idempotencyKey, replacesId: null });
      expect(listed[0]!.succeededAt).not.toBeNull();
      const observer = await service(OBSERVER);
      expect((await observer.listRefunds(id)).map(refund => refund.idempotencyKey)).toEqual([null, null]);
      expect(await (await service("@pgtest/nobody")).listRefunds(id)).toEqual([]);
      expect((await api.getRefund(one.refund!.id))!.idempotencyKey).toBe(first.idempotencyKey);
    });

    it("lets a succeeded refund fail later, and one refund replace it once", async () => {
      remote.currency = { ...TEST_CURRENCY_FEATURES, settlementCurrencies: ["CHF"], flags: PhisPaymentCurrencyFeatureFlag.SettlementRecords };
      const { api, id } = await paid();
      const made = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Return" });
      const pool = await requirePhiTestDatabase();
      await pool.query("UPDATE phis.payment_record_tasks SET state = 'done' WHERE payment_id = $1", [id]);
      const succeededAt = made.refund!.succeededAt;
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Again", replaces: made.refund!.id })).rejects.toMatchObject({ code: "invalid_state" });

      remote.states.get(id)!.refunds = remote.states.get(id)!.refunds.map(refund => ({ ...refund, status: "failed" as const }));
      await api.refresh(id);
      expect(await api.get(id)).toMatchObject({ refundedMinor: "0", status: "captured" });
      expect(await api.getRefund(made.refund!.id)).toMatchObject({ status: "failed", succeededAt });
      expect((await tasks(id)).find(task => task.refund_id === made.refund!.id)!.state).toBe("pending");

      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "2000", reason: "Again", replaces: made.refund!.id })).rejects.toMatchObject({ code: "invalid_state" });
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Again", replaces: made.refund!.id, tax: "all" })).rejects.toMatchObject({ code: "invalid_input" });
      // The fake keeps the failed refund beside the new one.
      const again = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Again", replaces: made.refund!.id });
      expect(again.refund).toMatchObject({ status: "succeeded", replacesId: made.refund!.id });
      expect(again.payment.refundedMinor).toBe("3000");
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Twice", replaces: made.refund!.id })).rejects.toMatchObject({ code: "invalid_state" });
      expect(await listPhisPaymentRefunds(pool, id)).toHaveLength(2);
    });

    /** A refund of 30 that succeeded and came back, under a tax handling Core records nothing for. */
    async function cameBack(tax: "none" | "provider" | "merchant-of-record") {
      const { api, id } = await paid();
      await (await requirePhiTestDatabase()).query("UPDATE phis.payments SET record = jsonb_set(record, '{pricing,tax}', to_jsonb($2::text)) WHERE id = $1", [id, tax]);
      const made = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Return" });
      const fail = async () => {
        remote.states.get(id)!.refunds = remote.states.get(id)!.refunds.map(entry => ({ ...entry, status: "failed" as const }));
        await api.refresh(id);
      };
      await fail();
      const dashboard = async (minor: string) => {
        const state = remote.states.get(id)!;
        state.refunds = [...state.refunds, { operationId: null, minor, status: "succeeded", binding: { reference: `re_${randomUUID()}`, data: {} }, additions: null }];
        await api.refresh(id);
        return (await api.listRefunds(id)).at(-1)!;
      };
      return { api, id, failed: made.refund!.id, dashboard };
    }

    it.each(["none", "provider", "merchant-of-record"] as const)("under %s refuses a plain refund and takes a dashboard refund of the same amount over", async tax => {
      const { api, id, failed, dashboard } = await cameBack(tax);
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1000", reason: "Other" })).rejects.toMatchObject({ code: "invalid_state", message: expect.stringContaining(failed) });
      expect(await dashboard("3000")).toMatchObject({ replacesId: failed });
      expect(notices).toEqual([]);
      await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1000", reason: "Other" });
      // Made good: replacing it again would pay twice.
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Twice", replaces: failed })).rejects.toMatchObject({ code: "invalid_state" });
    });

    it("leaves an outside refund of another amount on its own, tells Accounting and lets it be settled by hand", async () => {
      const { api, id, failed, dashboard } = await cameBack("none");
      const external = await dashboard("2000");
      expect(external.replacesId).toBeNull();
      expect(notices).toMatchObject([{ kind: "refund-unmatched", paymentId: id, failed: [{ id: failed }] }]);
      const pool = await requirePhiTestDatabase();
      const settle = (apply: boolean, acceptDifference = false) => settlePhisPaymentRefund(pool, { siteId: site.id, paymentId: id, failedId: failed, byIds: [external.id], apply, acceptDifference });
      expect(await settle(false)).toMatchObject({ applied: false, amountsDiffer: true, differenceMinor: "-1000", byHand: [] });
      await expect(settle(true)).rejects.toThrow("--accept-difference");
      expect((await api.getRefund(external.id))!.replacesId).toBeNull();
      const version = (await api.get(id))!.version;
      expect(await settle(true, true)).toMatchObject({ applied: true });
      expect(await api.getRefund(external.id)).toMatchObject({ replacesId: failed });
      expect((await api.get(id))!.version).toBe(version + 1);
      await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1000", reason: "Other" });
      await expect(settle(true, true)).rejects.toThrow("still to be made good");
    });
  });

  describe("recorded refunds", () => {
    // The payments here are created now; the start of today is never before them by day.
    const PAID_AT = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const record = (paymentId: string, minor: string, extra: { replaces?: string; idempotencyKey?: string; note?: string; paidAt?: string } = {}) =>
      ({ paymentId, idempotencyKey: randomUUID(), minor, paidAt: PAID_AT, note: "Bank transfer 7", ...extra });
    const events = async (paymentId: string) => (await (await requirePhiTestDatabase()).query(
      "SELECT 1 FROM phis.addon_event_outbox WHERE payment_id = $1 AND addon_id = $2 AND event = 'payment.changed'", [paymentId, CONSUMER])).rowCount;
    const rows = async (paymentId: string) => listPhisPaymentRefunds(await requirePhiTestDatabase(), paymentId);
    const fails = async (api: PhisPaymentEngine, paymentId: string) => {
      remote.states.get(paymentId)!.refunds = remote.states.get(paymentId)!.refunds.map(entry => ({ ...entry, status: "failed" as const }));
      await api.refresh(paymentId);
    };
    const dashboard = async (api: PhisPaymentEngine, paymentId: string, minor: string, status: "succeeded" | "pending" = "succeeded") => {
      const state = remote.states.get(paymentId)!;
      state.refunds = [...state.refunds, { operationId: null, minor, status, binding: { reference: `re_${randomUUID()}`, data: {} }, additions: null }];
      await api.refresh(paymentId);
    };

    it("writes a succeeded refund at once, asks the Provider nothing and owes it no record", async () => {
      remote.currency = { ...TEST_CURRENCY_FEATURES, settlementCurrencies: ["CHF"], flags: PhisPaymentCurrencyFeatureFlag.SettlementRecords };
      const { api, id } = await paid();
      const before = { tasks: await tasks(id), events: (await events(id))!, version: (await api.get(id))!.version };
      const execute = vi.spyOn(remote, "execute"); const observe = vi.spyOn(remote, "observe"); const recover = vi.spyOn(remote, "recover");
      const input = record(id, "3000", { paidAt: PAID_AT.replace("T00:00:00.000Z", "T01:00:00+01:00"), note: "  Bank transfer 7  " });
      const made = await api.recordRefund(input);
      expect(made).toMatchObject({ operation: { action: "refund", state: "succeeded", errorCode: null },
        payment: { status: "captured", refundedMinor: "3000", version: before.version + 1 },
        refund: { status: "succeeded", replacesId: null, idempotencyKey: input.idempotencyKey, additions: null, taxTransactionId: null,
          recorded: { paidAt: PAID_AT, note: "Bank transfer 7", recordedBy: null } } });
      expect(made.refund!.succeededAt).not.toBeNull();
      expect(await api.getRefund(made.refund!.id)).toEqual(made.refund);
      expect(await rows(id)).toMatchObject([{ binding: null, operationId: made.operation.id }]);
      expect(execute).not.toHaveBeenCalled(); expect(observe).not.toHaveBeenCalled(); expect(recover).not.toHaveBeenCalled();
      execute.mockRestore(); observe.mockRestore(); recover.mockRestore();
      expect(await tasks(id)).toEqual(before.tasks);
      expect(await events(id)).toBe(before.events + 1);

      // The same key answers the same, and writes nothing.
      expect((await api.recordRefund(input)).refund!.id).toBe(made.refund!.id);
      expect(await events(id)).toBe(before.events + 1);
      for (const other of [{ ...input, minor: "2000" }, { ...input, note: "Cash" }, { ...input, paidAt: PAID_AT.replace("T00:00", "T00:01") }]) {
        await expect(api.recordRefund(other)).rejects.toMatchObject({ code: "idempotency_conflict" });
      }
      // One key is never both a recorded refund and one sent to the Provider.
      await expect(api.refund({ paymentId: id, idempotencyKey: input.idempotencyKey, minor: "3000", reason: "Return" })).rejects.toMatchObject({ code: "idempotency_conflict" });
      const sent = { paymentId: id, idempotencyKey: randomUUID(), minor: "1000", reason: "Return" };
      await api.refund(sent);
      await expect(api.recordRefund(record(id, "1000", { idempotencyKey: sent.idempotencyKey }))).rejects.toMatchObject({ code: "idempotency_conflict" });
      // The Provider knows only its own; an observation keeps what was recorded.
      await api.refresh(id);
      expect(await api.get(id)).toMatchObject({ refundedMinor: "4000", status: "captured" });
      expect(await rows(id)).toHaveLength(2);
      expect(notices).toEqual([]);
    });

    it("stops at what is left of the capture, a pending refund at the Provider keeping its share", async () => {
      const { api, id } = await paid();
      await api.recordRefund(record(id, "4000"));
      await dashboard(api, id, "3000", "pending");
      await expect(api.recordRefund(record(id, "3001"))).rejects.toMatchObject({ code: "invalid_state" });
      await api.recordRefund(record(id, "3000"));
      expect((await api.get(id))!.refundedMinor).toBe("7000");
      await expect(api.recordRefund(record(id, "1"))).rejects.toMatchObject({ code: "invalid_state" });
    });

    it("refuses what is no refund: an unknown payment, tax without stated, a zero amount, the future", async () => {
      const { api, id } = await paid();
      await expect(api.recordRefund(record(randomUUID(), "1000"))).rejects.toMatchObject({ code: "not_found" });
      await expect(api.recordRefund({ ...record(id, "1000"), tax: "all" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(api.recordRefund(record(id, "0"))).rejects.toMatchObject({ code: "invalid_input" });
      await expect(api.recordRefund(record(id, "1000", { paidAt: new Date(Date.now() + HOUR).toISOString() }))).rejects.toMatchObject({ code: "invalid_input" });
      await expect((await service(OBSERVER)).recordRefund(record(id, "1000"))).rejects.toMatchObject({ code: "not_found" });
      expect(await rows(id)).toEqual([]);
    });

    it("asks neither the method's refund features nor an enabled profile", async () => {
      const { api, id } = await paid();
      const pool = await requirePhiTestDatabase();
      await pool.query("UPDATE phis.payments SET method_features = jsonb_set(method_features, '{flags}', '0') WHERE id = $1", [id]);
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1000", reason: "Return" })).rejects.toMatchObject({ code: "unsupported_operation" });
      await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "sandbox"))!, false);
      try {
        expect((await api.recordRefund(record(id, "1000"))).refund!.status).toBe("succeeded");
      } finally {
        await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "sandbox"))!, true);
      }
    });

    it("waits while a command of the payment is unresolved", async () => {
      const { api, id } = await paid();
      await (await requirePhiTestDatabase()).query(`UPDATE phis.payment_operations SET record = record || '{"state":"indeterminate"}' WHERE payment_id = $1`, [id]);
      await expect(api.recordRefund(record(id, "1000"))).rejects.toMatchObject({ code: "reconciliation_required" });
    });

    it("makes a failed refund good, once and only by its amount", async () => {
      const { api, id } = await paid();
      const made = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Return" });
      const failed = made.refund!.id;
      await expect(api.recordRefund(record(id, "3000", { replaces: failed }))).rejects.toMatchObject({ code: "invalid_state" });
      await fails(api, id);
      // Without `replaces` the same money would be reversed twice.
      await expect(api.recordRefund(record(id, "3000"))).rejects.toMatchObject({ code: "invalid_state", message: expect.stringContaining(failed) });
      await expect(api.recordRefund(record(id, "2000", { replaces: failed }))).rejects.toMatchObject({ code: "invalid_state" });
      await expect(api.recordRefund({ ...record(id, "3000", { replaces: failed }), tax: "all" })).rejects.toMatchObject({ code: "invalid_input" });
      const again = await api.recordRefund(record(id, "3000", { replaces: failed }));
      expect(again.refund).toMatchObject({ status: "succeeded", replacesId: failed });
      expect(again.payment.refundedMinor).toBe("3000");
      await expect(api.recordRefund(record(id, "3000", { replaces: failed }))).rejects.toMatchObject({ code: "invalid_state" });
      await api.refresh(id);
      expect((await api.get(id))!.refundedMinor).toBe("3000");
      expect(notices).toEqual([]);
    });

    it("keeps a refund at the Provider on top of a recorded one, caps the sum and tells Accounting once", async () => {
      const { api, id } = await paid();
      await api.recordRefund(record(id, "10000"));
      // Pending first: nothing went back yet.
      await dashboard(api, id, "2500", "pending");
      expect((await api.get(id))!.refundedMinor).toBe("10000");
      expect(notices).toEqual([]);
      const state = remote.states.get(id)!;
      state.refunds = state.refunds.map(entry => ({ ...entry, status: "succeeded" as const }));
      await api.refresh(id);
      await api.refresh(id);
      expect(await api.get(id)).toMatchObject({ status: "captured", refundedMinor: "10000", flags: 0 });
      const external = (await api.listRefunds(id)).find(refund => refund.recorded === null)!;
      expect(external).toMatchObject({ status: "succeeded", replacesId: null, idempotencyKey: null });
      expect(notices).toEqual([{ kind: "refund-exceeds", paymentId: id, reference: (await api.get(id))!.reference, refund: { id: external.id, amount: "CHF 25.00" } }]);
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1", reason: "More" })).rejects.toMatchObject({ code: "invalid_state" });
      await notifyPhisPaymentAccounting(site.id, notices[0]!);
      const pool = await requirePhiTestDatabase();
      expect((await pool.query("SELECT topic FROM phis.thread_notices WHERE site_id = $1 AND topic_key = $2", [site.id, external.id])).rows)
        .toEqual([{ topic: "payment-refund-exceeds" }]);
      expect((await listOpenPhisNoticesOfTopic(pool, PHIS_NOTICE_CORE_PROVIDER_ID, "payment-refund-exceeds")).filter(notice => notice.siteId === site.id)).toEqual([]);
    });

    it("refuses a day before the payment was created, by the Site's day", async () => {
      const { api, id } = await paid();
      const pool = await requirePhiTestDatabase();
      await pool.query("UPDATE phis.sites SET time_zone = 'Europe/Zurich' WHERE id = $1", [site.id]);
      try {
        await pool.query("UPDATE phis.payments SET created_at = '2026-12-10T23:30:00Z' WHERE id = $1", [id]);
        // Created on the 11th in Zurich: that day's start is taken, the day before is not.
        await expect(api.recordRefund(record(id, "1000", { paidAt: "2026-12-10T22:59:59Z" }))).rejects.toMatchObject({ code: "invalid_input" });
        await expect(api.recordRefund(record(id, "1000", { paidAt: "0000-01-01T00:00:00Z" }))).rejects.toMatchObject({ code: "invalid_input" });
        await expect(api.recordRefund(record(id, "1000", { paidAt: "0001-01-01T00:00:00Z" }))).rejects.toMatchObject({ code: "invalid_input" });
        expect((await api.recordRefund(record(id, "1000", { paidAt: "2026-12-10T23:00:00Z" }))).refund!.status).toBe("succeeded");
      } finally {
        await pool.query("UPDATE phis.sites SET time_zone = 'UTC' WHERE id = $1", [site.id]);
      }
    });

    it("still refuses a Provider whose refunds, with one in flight it does not list, pass the capture", async () => {
      const { api, id } = await paid();
      const execute = vi.spyOn(remote, "execute").mockRejectedValueOnce(new Error("connection reset"));
      const sent = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Return" });
      execute.mockRestore();
      expect(sent.operation.state).toBe("indeterminate");
      // Seven and a half thousand alone is within the capture, which the validation of the observation takes.
      const recover = vi.spyOn(remote, "recover").mockResolvedValue({ outcome: "unknown" });
      await expect(dashboard(api, id, "7500")).rejects.toMatchObject({ code: "provider_unavailable" });
      recover.mockRestore();
      expect((await api.get(id))!.refundedMinor).toBe("0");
      expect(await rows(id)).toHaveLength(1);
    });

    it("lets a refund at the Provider on top of a recorded one fail, and frees what is left", async () => {
      const { api, id } = await paid();
      await api.recordRefund(record(id, "9000"));
      await dashboard(api, id, "2500");
      expect((await api.get(id))!.refundedMinor).toBe("10000");
      expect(notices).toMatchObject([{ kind: "refund-exceeds" }]);
      await fails(api, id);
      expect((await api.get(id))!.refundedMinor).toBe("9000");
      // The failed 25 can never be made good beside 90 of 100.
      const external = (await api.listRefunds(id)).find(refund => refund.recorded === null)!;
      await expect(api.recordRefund(record(id, "2500", { replaces: external.id }))).rejects.toMatchObject({ code: "invalid_state" });
      await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "400", reason: "Rest" });
      await api.recordRefund(record(id, "600"));
      expect((await api.get(id))!.refundedMinor).toBe("10000");
    });

    it("keeps an open failed refund that still fits blocking beside a recorded one", async () => {
      const { api, id } = await paid();
      await api.recordRefund(record(id, "5000"));
      await dashboard(api, id, "2500");
      await fails(api, id);
      await expect(api.recordRefund(record(id, "1000"))).rejects.toMatchObject({ code: "invalid_state" });
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1000", reason: "Other" })).rejects.toMatchObject({ code: "invalid_state" });
    });

    it("says nothing of a pending refund on top of a recorded one that then fails", async () => {
      const { api, id } = await paid();
      await api.recordRefund(record(id, "9000"));
      await dashboard(api, id, "2500", "pending");
      expect((await api.get(id))!.refundedMinor).toBe("9000");
      await fails(api, id);
      expect((await api.get(id))!.refundedMinor).toBe("9000");
      expect(notices).toEqual([]);
      // It never succeeded: nothing is open.
      await api.recordRefund(record(id, "1000"));
    });

    it("takes a dashboard refund after a recorded one that made a failed one good as one of its own", async () => {
      const { api, id } = await paid();
      const made = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Return" });
      await fails(api, id);
      await api.recordRefund(record(id, "3000", { replaces: made.refund!.id }));
      await dashboard(api, id, "3000");
      const external = (await api.listRefunds(id)).at(-1)!;
      expect(external).toMatchObject({ replacesId: null, recorded: null });
      expect((await api.get(id))!.refundedMinor).toBe("6000");
      expect(notices).toEqual([]);
    });

    it("settles by hand a failed refund that was recorded before Core heard of the failure", async () => {
      const { api, id } = await paid();
      const made = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "3000", reason: "Return" });
      const recorded = await api.recordRefund(record(id, "3000"));
      await fails(api, id);
      await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1000", reason: "Other" })).rejects.toMatchObject({ code: "invalid_state" });
      const pool = await requirePhiTestDatabase();
      const settle = () => settlePhisPaymentRefund(pool, { siteId: site.id, paymentId: id, failedId: made.refund!.id, byIds: [recorded.refund!.id], apply: true, acceptDifference: false });
      expect(await settle()).toMatchObject({ applied: true, amountsDiffer: false, byHand: [] });
      expect(await api.getRefund(recorded.refund!.id)).toMatchObject({ replacesId: made.refund!.id, recorded: { note: "Bank transfer 7" } });
      await expect(settle()).rejects.toThrow("still to be made good");
      await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1000", reason: "Other" });
    });

    it("names the acting person, logs who recorded it, hides both from an observer and forgets a person who is gone", async () => {
      const { api, id } = await paid();
      const pool = await requirePhiTestDatabase();
      const userId = await createPhiTestUser(site);
      const manifest = { addonId: CONSUMER, jobs: [], eventHandlers: [] } as unknown as PhisAddonManifestV1;
      const capability = buildPhisPaymentsCapability({ scope: { siteId: site.id, siteKey: site.key, consumerAddonId: CONSUMER }, manifest,
        authority: { kind: "request", operator: true, actorUserId: userId }, signal: new AbortController().signal });
      vi.mocked(logRuntimeEvent).mockClear();
      const input = record(id, "3000");
      const made = await capability.recordRefund(input);
      await capability.recordRefund(input);
      const recordedBy = made.refund!.recorded!.recordedBy;
      expect(recordedBy).toBe((await pool.query<{ reference: string }>("SELECT reference FROM phis.entitlement_subjects WHERE site_id = $1 AND user_id = $2", [site.id, userId])).rows[0]!.reference);
      const logged = vi.mocked(logRuntimeEvent).mock.calls.filter(call => call[1] === "payment.refund.recorded");
      expect(logged).toEqual([["info", "payment.refund.recorded", expect.objectContaining({ pluginKey: CONSUMER, meta: { paymentId: id, refundId: made.refund!.id,
        replacesId: null, currency: "CHF", minor: "3000", paidAt: PAID_AT, actor: userId } })]]);
      expect(JSON.stringify(logged)).not.toContain("Bank transfer");

      const observer = await service(OBSERVER);
      const hidden = { paidAt: PAID_AT, note: null, recordedBy: null };
      expect(await observer.getRefund(made.refund!.id)).toMatchObject({ idempotencyKey: null, recorded: hidden });
      expect(await observer.listRefunds(id)).toMatchObject([{ idempotencyKey: null, recorded: hidden }]);
      expect(await api.listRefunds(id)).toMatchObject([{ recorded: { note: "Bank transfer 7", recordedBy } }]);

      // As the deletion of the account does (`account-deletion.mts`).
      await pool.query("DELETE FROM phis.entitlement_subjects WHERE site_id = $1 AND user_id = $2", [site.id, userId]);
      expect((await api.getRefund(made.refund!.id))!.recorded).toEqual({ paidAt: PAID_AT, note: "Bank transfer 7", recordedBy: null });
    });
  });

  describe("(d) a payment a customer's code brought to nothing", () => {
    const nothing = (paymentId: string) => {
      const state = remote.states.get(paymentId)!;
      Object.assign(state, { status: "captured", capturedMinor: "0", checkout: null, totals: { total: { currency: "CHF", minor: "0" }, customer: null, presentment: null, instrumentCountry: null,
        additions: [{ kind: "discount", minor: "2000", label: "All off", flags: 0, rate: null, jurisdiction: null, collectedBy: "merchant", code: "FREE" }] } });
    };

    it("is captured with 0, owes no settlement task and cannot be refunded", async () => {
      remote.currency = { ...TEST_CURRENCY_FEATURES, settlementCurrencies: ["CHF"], flags: PhisPaymentCurrencyFeatureFlag.SettlementRecords };
      const api = await service();
      const created = await api.create({ profileKey: "sandbox", reference: `order-${randomUUID()}`, idempotencyKey: randomUUID(), amount: { currency: "CHF", minor: "2000" },
        pricing: CODED, description: "Order", captureMode: "automatic", methodKey: "card", checkoutKind: "redirect", returnPath: "/return" });
      nothing(created.payment.id);
      await api.refresh(created.payment.id);
      const payment = (await api.get(created.payment.id))!;
      expect(payment).toMatchObject({ status: "captured", capturedMinor: "0" });
      expect(payment.capturedAt).not.toBeNull();
      expect(await tasks(payment.id)).toEqual([]);
      await expect(api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor: "1", reason: "No" })).rejects.toMatchObject({ code: "invalid_state" });
    });

    it("is refused where the total is not 0, or no code could have been entered", async () => {
      const { api, id } = await paid();
      Object.assign(remote.states.get(id)!, { capturedMinor: "0" });
      await expect(api.refresh(id)).rejects.toMatchObject({ code: "provider_unavailable" });
    });

    it("stores no method where a code may be entered, and pays a requested period with nothing", async () => {
      const api = await service();
      await expect(api.create({ profileKey: "sandbox", reference: `order-${randomUUID()}`, idempotencyKey: randomUUID(), amount: { currency: "CHF", minor: "2000" },
        pricing: CODED, description: "Order", captureMode: "automatic", methodKey: "card", checkoutKind: "redirect", returnPath: "/return",
        store: { payerReference: "payer" } })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(api.createSubscription(agreement({ first: terms("2000", CODED) }))).rejects.toMatchObject({ code: "invalid_input" });

      const created = await api.createSubscription(agreement({ first: terms("2000", CODED), collection: { mode: "payment-request", leadDays: 5 } }));
      nothing(created.payment!.payment.id);
      await api.refresh(created.payment!.payment.id);
      const id = created.subscription.id;
      expect((await read(api, id)).status).toBe("active");
      // What was paid for nothing gives no credit.
      expect((await api.subscriptionCredit(id))!.credit).toEqual({ currency: "CHF", minor: "0" });
    });
  });

  describe("(e) a notification of a payment Core does not have", () => {
    const deliver = async (reference: string) => buildPhisPaymentNotificationsCapability({ scope: { siteId: site.id, siteKey: site.key, consumerAddonId: providerBinding.addonId },
      method: "POST", headers: {}, body: new TextEncoder().encode(JSON.stringify({ reference, id: randomUUID(), subject: "payment" })),
      signal: new AbortController().signal }).receive({ profileKey: "sandbox" });

    it("is ignored, unless a Provider's own reference meets an unresolved creation", async () => {
      expect(await deliver(randomUUID())).toEqual({ outcome: "ignored" });
      expect(await deliver("tr_unknown")).toEqual({ outcome: "ignored" });

      const api = await service();
      const pool = await requirePhiTestDatabase();
      const created = await api.create({ profileKey: "sandbox", reference: `order-${randomUUID()}`, idempotencyKey: randomUUID(), amount: { currency: "CHF", minor: "500" },
        pricing: FINAL, description: "Order", captureMode: "automatic", methodKey: "card", checkoutKind: "redirect", returnPath: "/return" });
      await pool.query("UPDATE phis.payments SET binding = NULL WHERE id = $1", [created.payment.id]);
      await pool.query(`UPDATE phis.payment_operations SET record = record || '{"state":"indeterminate"}' WHERE payment_id = $1`, [created.payment.id]);
      await expect(deliver("tr_early")).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(await deliver(randomUUID())).toEqual({ outcome: "ignored" });
    });
  });
});
