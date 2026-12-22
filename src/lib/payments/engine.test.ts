import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PhisPaymentPricing, PhisPaymentProviderV1 } from "@phis/contracts/payments";
import { PhisPaymentEngine } from "./engine.ts";
import { ensurePhisPaymentSubscriptionPeriod, listPhisPaymentSubscriptionPeriods, readPhisPaymentSubscriptionPeriod } from "../../db/payment-subscriptions.mts";
import type { PhisPaymentProfile, PhisStoredPayment } from "./types.ts";

const state = vi.hoisted(() => ({ payment: null as unknown, operations: [] as unknown[], subscription: null as unknown, period: null as unknown,
  change: null as unknown, refunds: [] as unknown[], writes: [] as string[] }));
vi.mock("../db-transaction.ts", () => ({ withPoolTransaction: (_pool: unknown, run: (db: unknown) => unknown) => run({}) }));
vi.mock("../../db/payments.mts", async original => ({ ...await original<object>(),
  readPhisPayment: async () => state.payment, claimPhisPayment: async () => true, writePhisPayment: async () => {},
  listPhisPaymentOperations: async () => state.operations,
  writePhisPaymentOperation: async (_db: unknown, operation: { record: { id: string } }) => { state.writes.push(operation.record.id); },
  writePhisPaymentRefund: async (_db: unknown, refund: { record: { id: string } }) => { state.writes.push(refund.record.id); },
  listPhisPaymentRefunds: async () => state.refunds, readPhisPaymentProfile: async () => ({ key: "sandbox", grants: [] }) }));
vi.mock("../../db/payment-subscriptions.mts", async original => {
  const actual = await original<typeof import("../../db/payment-subscriptions.mts")>();
  // The period's own reads and writes stay real where a test passes a database of its own.
  return { ...actual,
    readPhisPaymentSubscriptionPeriod: async (db: { query?: unknown }, ...rest: [string, number, boolean?]) =>
      db.query ? actual.readPhisPaymentSubscriptionPeriod(db as never, ...rest) : state.period,
    readPhisPaymentSubscription: async () => state.subscription,
    readPhisPaymentSubscriptionChange: async () => state.change };
});

beforeEach(() => { state.operations = []; state.refunds = []; state.writes = []; });

function engine(provider: Partial<PhisPaymentProviderV1> = {}) {
  return new PhisPaymentEngine({ pool: {} as never, scope: { siteId: 1, siteKey: "demo", consumerAddonId: "@test/shop" }, signal: new AbortController().signal,
    publicBaseUrl: async () => "https://demo.invalid", resolveProvider: async () => provider as PhisPaymentProviderV1, merchantAuthorized: async () => true });
}

describe("a recovery's answer", () => {
  it("ends the operation and the payment where the Provider confirms the refusal", async () => {
    const operation = { record: { id: "operation-1", paymentId: "payment-1", action: "charge", state: "indeterminate", errorCode: "reconciliation_required" as string | null }, command: { action: "charge" } };
    const payment = { siteId: 1, consumerAddonId: "@test/shop", generation: 1, leaseToken: "lease", notifiedGeneration: null, binding: null, features: {},
      record: { id: "payment-1", status: "pending", flags: 1, version: 1, subscriptionId: null, storedMethodId: null, pricing: { basis: "final", tax: "none" }, lastObservedAt: null } };
    state.payment = payment; state.operations = [operation];
    await engine({ recover: async () => ({ outcome: "rejected", code: "payment_declined" }) })
      .reconcile(payment as unknown as PhisStoredPayment, { key: "sandbox" } as PhisPaymentProfile);
    expect(operation.record).toMatchObject({ state: "failed", errorCode: "payment_declined" });
    expect(payment.record.status).toBe("failed");
    expect(payment.record.flags).toBe(0);
    expect(state.writes).toEqual(["operation-1"]);
  });

  it("rewrites neither operations nor refunds a round left as they were", async () => {
    const operation = { record: { id: "operation-1", paymentId: "payment-1", action: "charge", state: "succeeded", errorCode: null }, command: { action: "charge" } };
    const payment = { siteId: 1, consumerAddonId: "@test/shop", generation: 1, leaseToken: "lease", notifiedGeneration: null, binding: null, features: {},
      record: { id: "payment-1", status: "pending", flags: 0, version: 1, subscriptionId: null, storedMethodId: null, pricing: { basis: "final", tax: "none" }, lastObservedAt: null } };
    state.payment = payment; state.operations = [operation];
    state.refunds = [{ record: { id: "refund-1", status: "succeeded" }, operationId: null, binding: null }];
    await (engine() as unknown as { apply(...args: unknown[]): Promise<boolean> }).apply(payment, { key: "sandbox" }, { outcome: "unknown" }, null);
    expect(state.writes).toEqual([]);
  });
});

describe("the credit for a period a change opened", () => {
  const credit = (timing: "now" | "period-end") => {
    state.change = { record: { id: "change-1", timing, recurring: { amount: { currency: "CHF", minor: "10000" } } } };
    state.period = { record: { status: "paid", startsAt: "2026-01-01T00:00:00.000Z", endsAt: "2026-02-01T00:00:00.000Z", endedEarlyAt: null,
      amount: { currency: "CHF", minor: "60000" }, paymentIds: [], changeId: "change-1" } };
    const subscription = { request: {}, record: { id: "subscription-1", period: { index: 1 } } };
    return (engine() as unknown as { unusedCredit(db: unknown, subscription: unknown, at: Date): Promise<bigint> })
      .unusedCredit({}, subscription, new Date("2026-01-01T00:00:00.000Z"));
  };

  it("counts the recurring amount of a `now` change, not the due with its one-time part", async () => {
    expect(await credit("now")).toBe(BigInt(10000));
  });

  it("counts what a renewal under a scheduled change was charged", async () => {
    expect(await credit("period-end")).toBe(BigInt(60000));
  });
});

describe("an open period after a price change", () => {
  const lined = (minor: string, email: string) => ({ basis: "final", tax: "none", promotionCodes: "none", shipping: null, discounts: [], customer: { email },
    lineItems: [{ reference: "plan", quantity: 1, unitMinor: minor }] }) as unknown as PhisPaymentPricing;
  const settle = async (recurringMinor: string, pricing: PhisPaymentPricing, opened?: PhisPaymentPricing) => {
    state.subscription = { request: {}, record: { id: "subscription-1", reference: "plan-1", profileKey: "sandbox", status: "past_due", flags: 0,
      period: { index: 0 }, collection: { mode: "automatic" }, payerReference: "payer", recurring: { amount: { currency: "CHF", minor: recurringMinor }, pricing, description: "Plan" } } };
    state.period = { pricing: opened, record: { status: "open", amount: { currency: "CHF", minor: "1000" }, graceEndsAt: "2999-01-01T00:00:00.000Z", paymentIds: [] } };
    const subject = engine();
    // Both are private; the spies stand in for the reads and the Provider call around the pricing choice.
    const inner = subject as unknown as { subscription(): Promise<unknown>; createPayment(input: unknown): Promise<unknown> };
    vi.spyOn(inner, "subscription").mockResolvedValue({ subscription: state.subscription });
    const create = vi.spyOn(inner, "createPayment").mockResolvedValue(null);
    await subject.settleSubscription({ subscriptionId: "subscription-1", idempotencyKey: "settle-1", methodKey: "card", checkoutKind: "redirect", returnPath: "/return" } as never);
    return create.mock.calls[0]![0] as { amount: { minor: string }; pricing: PhisPaymentPricing };
  };

  it("is charged with the pricing it was opened with when the amount moved", async () => {
    const opened = lined("1000", "a@example.invalid");
    expect(await settle("1200", lined("1200", "b@example.invalid"), opened)).toMatchObject({ amount: { minor: "1000" }, pricing: opened });
  });

  it("takes corrected terms that leave the amount as it is, and today's terms for a period stored without any", async () => {
    const corrected = lined("1000", "b@example.invalid");
    expect((await settle("1000", corrected, lined("1000", "a@example.invalid"))).pricing).toBe(corrected);
    const current = lined("1200", "a@example.invalid");
    expect((await settle("1200", current)).pricing).toBe(current);
  });

  it("keeps the stored pricing beside the record, out of what a consumer reads", async () => {
    let stored: unknown;
    const db = { query: async (sql: string, values: unknown[]) => {
      if (sql.startsWith("INSERT")) { stored = JSON.parse(values[2] as string); return { rows: [] }; }
      return { rows: [{ record: stored, attempts: 0, moments: 0, settlement_key: null }] };
    } };
    const opened = lined("1000", "a@example.invalid");
    await ensurePhisPaymentSubscriptionPeriod(db as never, { subscriptionId: "subscription-1", index: 1 } as never, opened);
    expect(await readPhisPaymentSubscriptionPeriod(db as never, "subscription-1", 1)).toMatchObject({ pricing: opened, record: { index: 1 } });
    expect((await listPhisPaymentSubscriptionPeriods(db as never, "subscription-1"))[0]).not.toHaveProperty("pricing");
  });
});
