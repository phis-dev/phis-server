import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PhisPaymentAdditionFlag, PhisPaymentFlag, type PhisPaymentMethodReach, type PhisPaymentPricing, type PhisPaymentProfileDraft, type PhisPaymentProviderCommand, type PhisPaymentProviderExecution,
  type PhisPaymentProviderObservation, type PhisPaymentProviderV1 } from "@phis/contracts/payments";
import { TEST_ALL_METHOD_FLAGS, TEST_CURRENCY_FEATURES, TEST_OPEN_REACH, testPricingFeatures } from "../../test/payment-features.ts";
import { PhisPaymentEngine } from "@/lib/payments/engine";
import { PHIS_PAYMENT_KNOCK_REPEATS } from "@/lib/constants/payments";
import { logRuntimeEvent } from "@/lib/log";
import { buildPhisPaymentNotificationsCapability } from "@/lib/payments/runtime";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger.ts";
import { withPoolTransaction } from "@/lib/db-transaction";
import { claimPhisPaymentReceipt, findPhisPaymentForNotification, listPhisPaymentRecoveryCandidates, listPhisPaymentRefunds, readPhisPayment, readPhisPaymentProfile,
  recordPhisPaymentProfileFeatures, setPhisPaymentProfileEnabled, writePhisPaymentProfile, claimPhisPayment } from "./payments.mts";
import type { PhisStoredPayment } from "@/lib/payments/types";
import { closePhiTestPool, createPhiTestSite, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";

const providerBinding = vi.hoisted(() => ({ addonId: "@pgtest/payment-provider", factory: null as null | (() => unknown) }));
vi.mock("@/lib/addons/services.ts", () => ({ resolvePhisServiceProvider: async () => ({ addonId: providerBinding.addonId, factory: providerBinding.factory }) }));
vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));
vi.mock("@/lib/log", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/log")>()), logRuntimeEvent: vi.fn() }));
const CONSUMER = "@pgtest/payment-consumer";
const OTHER_CONSUMER = "@pgtest/payment-other";

class FakeProvider implements PhisPaymentProviderV1 {
  states = new Map<string, PhisPaymentProviderObservation>();
  calls: Record<string, number> = {};
  unknownAfter: string | null = null;
  malformedRefusal = false;
  unavailable = false;
  pause: Promise<void> | null = null;
  entered: (() => void) | null = null;
  checkoutExpiry: { minSeconds: number; maxSeconds: number } | null = null;
  lastCreate: Extract<PhisPaymentProviderCommand, { action: "create" }> | null = null;
  /** Offers `provider-ui` and answers it with this plan for a payment created for it. */
  uiPlan: Extract<NonNullable<PhisPaymentProviderObservation["checkout"]>, { kind: "provider-ui" }> | null = null;
  /** What the card takes in the probed currency; open unless a test bounds it. */
  reach: PhisPaymentMethodReach = { ...TEST_OPEN_REACH };
  async probe() { return { merchantIdentity: "acct_test", mode: "test" as const, methods: [{ methodKey: "card", title: "Test card",
    features: { captureModes: ["automatic", "manual"] as const, checkoutKinds: this.uiPlan ? ["redirect", "provider-ui"] as const : ["redirect"] as const, flags: TEST_ALL_METHOD_FLAGS,
      // Tax on top of the lines is the Provider's only where it sells as Merchant of Record; the merchant's own is stated (`taxes:v1`).
      pricing: testPricingFeatures({ bases: ["final", "net"], tax: ["none", "merchant-of-record"], maxDiscounts: 1, promotionCodes: "alone", collectsCustomerDetails: true,
        merchantOfRecord: { countries: ["CH", "DE"], taxCategories: ["general"], businessTaxIds: ["charge"] } }),
      currency: TEST_CURRENCY_FEATURES, checkoutExpiry: this.checkoutExpiry, reach: this.reach } }] }; }
  async execute(command: PhisPaymentProviderCommand): Promise<PhisPaymentProviderExecution> {
    this.calls[command.action] = (this.calls[command.action] ?? 0) + 1;
    if (command.action === "create") this.lastCreate = structuredClone({ ...command, signal: undefined }) as unknown as typeof this.lastCreate;
    this.entered?.(); if (this.pause) await this.pause;
    let state = this.states.get(command.paymentId);
    if (command.action === "create") {
      state = { binding: { reference: `remote-${command.paymentId}`, data: { id: command.paymentId } }, merchantIdentity: "acct_test", mode: "test",
        status: "awaiting_customer", amount: command.amount, authorizedMinor: "0", capturedMinor: "0", authorizationExpiresAt: null,
        // A fixed-total policy knows its total at once; a line-item policy learns it from the customer's location.
        totals: "lineItems" in command.pricing ? null : { total: command.amount, additions: [], customer: null, presentment: null, instrumentCountry: null },
        checkout: command.checkoutKind === "provider-ui" && this.uiPlan ? structuredClone(this.uiPlan)
          : { kind: "redirect", url: "https://provider.example/checkout#provider-fragment", expiresAt: null }, refunds: [] };
      this.states.set(command.paymentId, state);
    }
    if (!state) throw new Error("Missing test remote payment");
    if (command.action === "capture") { state.status = "captured"; state.capturedMinor = command.minor; state.authorizedMinor = "0"; state.checkout = null; }
    if (command.action === "cancel") { state.status = "expired"; state.checkout = null; state.authorizedMinor = "0"; }
    if (command.action === "refund") state.refunds = [...state.refunds, { operationId: command.operationId, minor: command.minor, status: "succeeded",
      binding: { reference: randomUUID(), data: {} }, additions: null }];
    if (this.unknownAfter === command.action) { this.unknownAfter = null; return { outcome: "unknown" }; }
    if (this.malformedRefusal) { this.malformedRefusal = false; return { outcome: "rejected", code: "sensitive-provider-error" } as unknown as PhisPaymentProviderExecution; }
    return { outcome: "applied", observation: structuredClone(state) };
  }
  observeCalls = 0;
  observePause: Promise<void> | null = null;
  observeEntered: (() => void) | null = null;
  onObserve: (() => Promise<void>) | null = null;
  async observe({ binding }: Parameters<PhisPaymentProviderV1["observe"]>[0]) {
    if (this.unavailable) throw new Error("Provider is unavailable");
    this.observeCalls += 1;
    const state = this.states.get(binding.data.id!);
    if (!state) throw new Error("Missing test remote payment");
    // What the Provider says is read when it is asked, and travels back after whatever the test holds it for.
    const answer = structuredClone(state);
    this.observeEntered?.(); if (this.observePause) await this.observePause;
    await this.onObserve?.();
    return answer;
  }
  async recover({ command }: Parameters<PhisPaymentProviderV1["recover"]>[0]): Promise<PhisPaymentProviderExecution> {
    if (this.unavailable) return { outcome: "unknown" };
    const state = this.states.get(command.paymentId);
    return state ? { outcome: "applied", observation: structuredClone(state) } : { outcome: "unknown" };
  }
  async verifyNotification(input: Parameters<PhisPaymentProviderV1["verifyNotification"]>[0]) {
    if (input.headers.signature !== "verified") return { outcome: "rejected" as const };
    const body = JSON.parse(Buffer.from(input.body).toString()) as { paymentId: string; id: string; irrelevant?: boolean };
    return body.irrelevant ? { outcome: "irrelevant" as const } : { outcome: "verified" as const, reference: body.paymentId, deliveryId: body.id };
  }
}

describe("durable Payment execution", () => {
  let site: PhiTestSite; let otherSite: PhiTestSite;
  const remote = new FakeProvider();
  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("payments"); otherSite = await createPhiTestSite("payments-other");
    providerBinding.factory = () => remote;
    for (const addon of [providerBinding.addonId, CONSUMER, OTHER_CONSUMER]) await pool.query(`INSERT INTO phis.server_addons
      (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
      VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);
    for (const selected of [site, otherSite]) {
      const policy = { requires: [], jobs: [], events: [] };
      const profile = await writePhisPaymentProfile(pool, selected.id, providerBinding.addonId, {
        key: "sandbox", providerKey: "@pgtest/payment-provider/test", mode: "test", credentialReferences: {}, observers: [], grants: [CONSUMER, OTHER_CONSUMER].map(consumerAddonId => ({
          consumerAddonId, operations: ["read", "create", "complete", "refresh", "capture", "cancel", "refund"], merchantActions: { capture: policy, cancel: policy, refund: policy },
        })),
      }, false);
      await recordPhisPaymentProfileFeatures(pool, profile, "acct_test", "test", "CHF", []);
      await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, selected.id, "sandbox"))!, true);
    }
  });
  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    // Fixture-only teardown; the product deliberately exposes no financial purge.
    for (const selected of [site, otherSite].filter(Boolean)) {
      await pool.query("DELETE FROM phis.addon_event_outbox WHERE site_id = $1", [selected.id]);
      await pool.query("DELETE FROM phis.payment_notification_receipts WHERE site_id = $1", [selected.id]);
      await pool.query("DELETE FROM phis.payment_refunds WHERE payment_id IN (SELECT id FROM phis.payments WHERE site_id = $1)", [selected.id]);
      await pool.query("DELETE FROM phis.payment_operations WHERE site_id = $1", [selected.id]);
      await pool.query("DELETE FROM phis.payments WHERE site_id = $1", [selected.id]);
      await pool.query("DELETE FROM phis.payment_profiles WHERE site_id = $1", [selected.id]);
    }
    for (const addon of [providerBinding.addonId, CONSUMER, OTHER_CONSUMER]) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await dropPhiTestSites(); await closePhiTestPool();
  });
  async function service(selected = site, consumerAddonId = CONSUMER, merchant = true) {
    return new PhisPaymentEngine({ pool: await requirePhiTestDatabase(), scope: { siteId: selected.id, siteKey: selected.key, consumerAddonId },
      signal: new AbortController().signal, publicBaseUrl: async () => `https://${selected.key}.invalid`, resolveProvider: async () => remote, merchantAuthorized: async () => merchant });
  }
  async function uiService(modules: readonly string[]) {
    return new PhisPaymentEngine({ pool: await requirePhiTestDatabase(), scope: { siteId: site.id, siteKey: site.key, consumerAddonId: CONSUMER },
      signal: new AbortController().signal, publicBaseUrl: async () => `https://${site.key}.invalid`, resolveProvider: async () => remote, merchantAuthorized: async () => true,
      activeModuleIds: async () => modules });
  }
  it("stores and returns a provider-ui plan for a payment, refused where the Module is not running", async () => {
    const moduleId = `${providerBinding.addonId}/modules/ui`;
    remote.uiPlan = { kind: "provider-ui", moduleId, adapterKey: "embedded", parameters: { publishableKey: "pk_test_1", clientSecret: "cs_test_1" }, expiresAt: null };
    try {
      const ui = input({ checkoutKind: "provider-ui" as const });
      const created = await (await uiService([moduleId])).create(ui);
      expect(created.payment.checkout).toEqual(remote.uiPlan);
      expect((await (await uiService([moduleId])).get(created.payment.id))?.checkout).toEqual(remote.uiPlan);
      expect(remote.lastCreate?.checkoutKind).toBe("provider-ui");
      // The Module is not running on the Site: the plan is refused, nothing is stored as a plan.
      const refused = await (await uiService([])).create(input({ checkoutKind: "provider-ui" as const }));
      expect(refused.payment.checkout).toBeNull();
      expect(refused.payment.status).toBe("created");
    } finally { remote.uiPlan = null; }
  });
  function input(overrides = {}) { return { profileKey: "sandbox", reference: randomUUID(), idempotencyKey: randomUUID(), amount: { currency: "CHF", minor: "1990" },
    pricing: { basis: "final", tax: "none" } as PhisPaymentPricing, description: "Test purchase", captureMode: "automatic" as const, methodKey: "card", checkoutKind: "redirect" as const, returnPath: "/return", ...overrides }; }
  const netPricing: PhisPaymentPricing = { basis: "net", tax: "merchant-of-record", promotionCodes: "provider", customer: null,
    lineItems: [{ reference: "sku-1", description: "Widget", quantity: 2, unitMinor: "1000", taxCategory: "general", providerTaxCodes: null, product: null, payee: null }],
    shipping: { minor: "500", taxCategory: "shipping" }, discounts: [{ reference: "promo-spring", label: "Spring sale", minor: "500" }] };
  const addition = (kind: "tax" | "shipping" | "discount", minor: string, patch = {}) => ({ kind, minor, label: kind,
    flags: kind === "shipping" ? PhisPaymentAdditionFlag.Inclusive : 0, rate: null, jurisdiction: null, collectedBy: "merchant" as "merchant" | "provider", code: null, ...patch });
  /** The tax a Merchant of Record adds and owes. */
  const mor = (minor: string, patch = {}) => addition("tax", minor, { collectedBy: "provider", ...patch });
  async function captured() {
    const api = await service(); const result = await api.create(input()); const state = remote.states.get(result.payment.id)!;
    state.status = "captured"; state.capturedMinor = "1990"; state.checkout = null;
    await api.refresh(result.payment.id);
    return { api, id: result.payment.id, state };
  }
  function hook(paymentId: string, id = randomUUID(), signature = "verified") {
    return buildPhisPaymentNotificationsCapability({ scope: { siteId: site.id, siteKey: site.key, consumerAddonId: providerBinding.addonId },
      method: "POST", headers: { signature }, body: Buffer.from(JSON.stringify({ paymentId, id })), signal: new AbortController().signal });
  }

  it("creates CHF, EUR and USD independently and stores their exponents", async () => {
    const api = await service();
    for (const currency of ["CHF", "EUR", "USD"]) {
      const result = await api.create(input({ amount: { currency, minor: "1990" } }));
      expect(result.payment.amount).toEqual({ currency, minor: "1990" });
      expect(result.operation.state).toBe("succeeded");
      expect((await readPhisPayment(await requirePhiTestDatabase(), site.id, result.payment.id))?.currencyExponent).toBe(2);
    }
  });
  it("creates the checked Payment/outbox structure on a fresh schema", async () => {
    const pool = await requirePhiTestDatabase(); const client = await pool.connect();
    const schema = `pgtest_payment_ddl_${randomUUID().replaceAll("-", "")}`;
    // Only a fixture-owned scratch namespace is created, and the whole DDL is rolled back.
    const ddl = (await readFile(new URL("../../scripts/sql/001_create_phis.pgsql", import.meta.url), "utf8")).replace(/\bphis\b/g, schema);
    try {
      await client.query("BEGIN"); await client.query(ddl);
      const columns = (await client.query<{ column_name: string; is_nullable: string }>(
        "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'addon_event_outbox'", [schema])).rows;
      expect(columns.find(c => c.column_name === "thread_id")?.is_nullable).toBe("YES");
      expect(columns.some(c => c.column_name === "payment_id")).toBe(true);
      const constraints = (await client.query<{ conname: string }>(
        "SELECT conname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $1 AND t.relname = 'addon_event_outbox'", [schema])).rows;
      expect(constraints.some(c => c.conname === "addon_event_outbox_subject_check")).toBe(true);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
  it("reuses a durable command without a second remote operation and rejects changed arguments", async () => {
    const api = await service(); const args = input(); const count = remote.calls.create ?? 0;
    const first = await api.create(args); const retry = await api.create(args);
    expect(retry.operation.id).toBe(first.operation.id); expect(remote.calls.create).toBe(count + 1);
    await expect(api.create({ ...args, amount: { currency: "CHF", minor: "1991" } })).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
  it("returns one reserved operation to concurrent identical callers", async () => {
    const api = await service(); const args = input(); let release!: () => void;
    remote.pause = new Promise<void>(r => { release = r; });
    let entered!: () => void; const entry = new Promise<void>(r => { entered = r; }); remote.entered = entered;
    const count = remote.calls.create ?? 0; const first = api.create(args); await entry;
    const concurrent = await api.create(args); expect(concurrent.operation.state).toBe("reserved");
    release(); await first; remote.pause = null; remote.entered = null;
    expect(remote.calls.create).toBe(count + 1);
  });
  it("blocks another active attempt, but permits a new attempt after confirmed expiry", async () => {
    const api = await service(); const args = input(); const result = await api.create(args);
    await expect(api.create({ ...args, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "active_attempt_exists" });
    await api.cancel({ paymentId: result.payment.id, idempotencyKey: randomUUID() });
    expect((await api.create({ ...args, idempotencyKey: randomUUID() })).payment.id).not.toBe(result.payment.id);
  });
  it("hides payments, operations and refunds from another Site or consumer", async () => {
    const api = await service(); const result = await api.create(input());
    for (const inaccessible of [await service(otherSite), await service(site, OTHER_CONSUMER)]) {
      expect(await inaccessible.get(result.payment.id)).toBeNull(); expect(await inaccessible.getOperation(result.operation.id)).toBeNull();
      await expect(inaccessible.cancel({ paymentId: result.payment.id, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "not_found" });
    }
    const { id } = await captured(); const refund = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "500", reason: "Return" });
    expect(await (await service(site, OTHER_CONSUMER)).getRefund(refund.refund!.id)).toBeNull();
  });
  it("requires merchant authority in addition to an operation grant", async () => {
    const { id } = await captured(); const customer = await service(site, CONSUMER, false);
    await expect(customer.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "500", reason: "Return" })).rejects.toMatchObject({ code: "forbidden" });
  });
  it("recovers remote acceptance after a timeout without recreating a checkout", async () => {
    const api = await service(); const args = input(); remote.unknownAfter = "create";
    const count = remote.calls.create ?? 0; const result = await api.create(args);
    expect(result.operation.state).toBe("indeterminate"); expect(result.payment.flags & PhisPaymentFlag.ReconciliationRequired).toBe(PhisPaymentFlag.ReconciliationRequired);
    const retry = await api.create(args); expect(retry.operation.state).toBe("succeeded"); expect(retry.payment.flags & PhisPaymentFlag.ReconciliationRequired).toBe(0);
    expect(remote.calls.create).toBe(count + 1);
  });
  it("does not persist or expose a malformed Provider refusal after submission", async () => {
    const api = await service(); remote.malformedRefusal = true;
    const result = await api.create(input());
    expect(result.operation.state).toBe("indeterminate");
    expect(JSON.stringify(result)).not.toContain("sensitive-provider-error");
    await api.refresh(result.payment.id);
    expect((await api.getOperation(result.operation.id))?.state).toBe("succeeded");
  });
  it("keeps manual approval separate from one final partial capture", async () => {
    const api = await service(); const result = await api.create(input({ captureMode: "manual" }));
    const state = remote.states.get(result.payment.id)!; state.status = "authorized"; state.authorizedMinor = "1990"; state.checkout = null;
    const complete = await api.complete({ paymentId: result.payment.id, idempotencyKey: randomUUID() });
    expect(complete.payment.status).toBe("authorized"); expect(complete.payment.capturedMinor).toBe("0");
    const capture = await api.capture({ paymentId: result.payment.id, idempotencyKey: randomUUID(), minor: "1500" });
    expect(capture.payment.capturedMinor).toBe("1500");
    await expect(api.capture({ paymentId: result.payment.id, idempotencyKey: randomUUID(), minor: "490" })).rejects.toMatchObject({ code: "invalid_state" });
  });
  it("retains an unknown refund reservation and resumes the same refund", async () => {
    const { api, id } = await captured(); remote.unknownAfter = "refund";
    const args = { paymentId: id, idempotencyKey: randomUUID(), minor: "500", reason: "Return" }; const count = remote.calls.refund ?? 0;
    const result = await api.refund(args); expect(result.refund?.status).toBe("pending"); expect(result.payment.refundedMinor).toBe("0");
    await expect(api.refund({ ...args, idempotencyKey: randomUUID(), minor: "1800" })).rejects.toMatchObject({ code: "reconciliation_required" });
    const retry = await api.refund(args); expect(retry.refund?.id).toBe(result.refund?.id); expect(retry.payment.refundedMinor).toBe("500");
    expect(remote.calls.refund).toBe(count + 1);
  });
  it("prevents two concurrent refunds from reserving more than captured funds", async () => {
    const { api, id } = await captured();
    const results = await Promise.allSettled([1, 2].map(() => api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1500", reason: "Return" })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect((await api.get(id))!.refundedMinor).toBe("1500");
  });
  it("tracks pending and external refunds and releases confirmed failed reservations", async () => {
    const { api, id, state } = await captured();
    state.refunds = [{ operationId: null, binding: { reference: randomUUID(), data: {} }, minor: "500", status: "pending", additions: null }];
    await api.refresh(id); expect((await api.get(id))!.refundedMinor).toBe("0");
    await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1600", reason: "Return" })).rejects.toMatchObject({ code: "invalid_state" });
    state.refunds[0]!.status = "failed"; await api.refresh(id);
    await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1600", reason: "Return" });
    expect((await api.get(id))!.refundedMinor).toBe("1600");
    expect(await listPhisPaymentRefunds(await requirePhiTestDatabase(), id)).toHaveLength(2);
  });
  it("never regresses confirmed capture on a delayed expired observation", async () => {
    const { api, id, state } = await captured(); state.status = "expired"; state.capturedMinor = "0";
    await expect(api.refresh(id)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect((await api.get(id))!.status).toBe("captured"); expect((await api.get(id))!.capturedMinor).toBe("1990");
  });
  it("rejects wrong merchant, mode, amount or currency observations without settling", async () => {
    const api = await service();
    for (const patch of [{ merchantIdentity: "acct_other" }, { mode: "live" }, { amount: { currency: "EUR", minor: "1990" } }, { amount: { currency: "CHF", minor: "1991" } }]) {
      const result = await api.create(input()); const state = remote.states.get(result.payment.id)!;
      Object.assign(state, patch); await expect(api.refresh(result.payment.id)).rejects.toMatchObject({ code: "provider_unavailable" });
      expect((await api.get(result.payment.id))!.status).toBe("awaiting_customer");
    }
  });
  it("updates last observation time without emitting a new version for unchanged facts", async () => {
    const api = await service(); const result = await api.create(input()); const version = result.payment.version;
    await api.refresh(result.payment.id); expect((await api.get(result.payment.id))!.version).toBe(version);
  });
  it("fences an expired claim so an earlier response cannot overwrite the new owner", async () => {
    const api = await service(); const result = await api.create(input()); const pool = await requirePhiTestDatabase();
    const first = await withPoolTransaction(pool, async db => { const payment = (await readPhisPayment(db, site.id, result.payment.id, null, true))!; await claimPhisPayment(db, payment); return payment; });
    await pool.query("UPDATE phis.payments SET lease_until = NOW() - interval '1 second' WHERE id = $1", [result.payment.id]);
    const next = await withPoolTransaction(pool, async db => { const payment = (await readPhisPayment(db, site.id, result.payment.id, null, true))!; await claimPhisPayment(db, payment); return payment; });
    expect(next.leaseToken).not.toBe(first.leaseToken); expect(next.generation).toBeGreaterThan(first.generation);
    // Calling the finishing path with the stale claim must fail before any state write.
    await expect((api as unknown as { apply(...args: unknown[]): Promise<void> }).apply(first, await readPhisPaymentProfile(pool, site.id, "sandbox"), { outcome: "unknown" }, null)).rejects.toMatchObject({ code: "provider_unavailable" });
    await pool.query("UPDATE phis.payments SET lease_token = NULL, lease_until = NULL WHERE id = $1", [result.payment.id]);
  });
  it("acknowledges a signed notification only with durable inbox, payment and owner outbox", async () => {
    vi.mocked(schedulePhisAddonEventDelivery).mockClear();
    const { api, id, state } = await captured(); const deliveryId = randomUUID();
    state.refunds = [{ operationId: null, binding: { reference: randomUUID(), data: {} }, minor: "500", status: "succeeded", additions: null }];
    const ingress = hook(id, deliveryId); expect(await ingress.receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
    expect(await ingress.receive({ profileKey: "sandbox" })).toEqual({ outcome: "duplicate" });
    expect(schedulePhisAddonEventDelivery).toHaveBeenCalledTimes(2);
    expect(schedulePhisAddonEventDelivery).toHaveBeenLastCalledWith(site.id);
    expect((await api.get(id))!.refundedMinor).toBe("500");
    const pool = await requirePhiTestDatabase();
    const receipt = (await pool.query<{ processed: boolean }>("SELECT processed FROM phis.payment_notification_receipts WHERE site_id = $1 AND delivery_id = $2", [site.id, deliveryId])).rows[0];
    expect(receipt?.processed).toBe(true);
    const recipients = (await pool.query<{ addon_id: string; subject_kind: string; thread_id: number | null }>("SELECT addon_id, subject_kind, thread_id FROM phis.addon_event_outbox WHERE payment_id = $1", [id])).rows;
    expect(recipients.length).toBeGreaterThan(0); expect(recipients.every(r => r.addon_id === CONSUMER && r.subject_kind === "payment" && r.thread_id === null)).toBe(true);
  });
  it("does not acknowledge a live competing receipt as a completed duplicate", async () => {
    const api = await service(); const result = await api.create(input()); const pool = await requirePhiTestDatabase(); const id = randomUUID();
    const payment = (await findPhisPaymentForNotification(pool, site.id, "sandbox", result.payment.id)) as PhisStoredPayment;
    expect(await claimPhisPaymentReceipt(pool, payment, id)).not.toBe("busy");
    await expect(hook(result.payment.id, id).receive({ profileKey: "sandbox" })).rejects.toMatchObject({ code: "provider_unavailable" });
    await pool.query("UPDATE phis.payment_notification_receipts SET claim_until = NOW() - interval '1 second' WHERE delivery_id = $1", [id]);
    expect(await hook(result.payment.id, id).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
  });
  it("retains retryability after Provider failure and rejects unsigned or unknown correlation", async () => {
    const api = await service(); const result = await api.create(input()); const id = randomUUID();
    await expect(hook(result.payment.id, id, "forged").receive({ profileKey: "sandbox" })).rejects.toMatchObject({ code: "invalid_input" });
    // A payment Core does not have is another installation's on the same merchant account: taken, nothing to do.
    expect(await hook(randomUUID()).receive({ profileKey: "sandbox" })).toEqual({ outcome: "ignored" });
    remote.unavailable = true;
    await expect(hook(result.payment.id, id).receive({ profileKey: "sandbox" })).rejects.toMatchObject({ code: "provider_unavailable" });
    remote.unavailable = false;
    expect(await hook(result.payment.id, id).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
  });
  describe("a notification that meets a held payment", () => {
    const pool = () => requirePhiTestDatabase();
    const row = async (id: string) => (await (await pool()).query<{ notified_generation: number | null; lease_until: Date | null }>(
      "SELECT notified_generation, lease_until FROM phis.payments WHERE id = $1", [id])).rows[0]!;
    const receipt = async (deliveryId: string) => (await (await pool()).query<{ processed: boolean }>(
      "SELECT processed FROM phis.payment_notification_receipts WHERE site_id = $1 AND delivery_id = $2", [site.id, deliveryId])).rows[0];
    const candidates = async () => (await listPhisPaymentRecoveryCandidates(await pool(), 10_000)).map(c => c.id);
    async function awaiting() { const api = await service(); const result = await api.create(input()); return { api, id: result.payment.id }; }
    async function holdLease(id: string) {
      return withPoolTransaction(await pool(), async db => { const payment = (await readPhisPayment(db, site.id, id, null, true))!; await claimPhisPayment(db, payment); return payment; });
    }

    it("answers both notifications of one payment and observes after the second", async () => {
      const { api, id } = await awaiting(); const state = remote.states.get(id)!;
      const first = randomUUID(); const second = randomUUID();
      let release!: () => void; remote.observePause = new Promise<void>(r => { release = r; });
      let entered!: () => void; const asked = new Promise<void>(r => { entered = r; }); remote.observeEntered = entered;
      const before = remote.observeCalls;
      // The first reconciliation asks the Provider -- which says the customer has not paid yet -- and is held there.
      const one = hook(id, first).receive({ profileKey: "sandbox" }); await asked;
      // The payment goes through; the second notification arrives while the first holds the payment.
      state.status = "captured"; state.capturedMinor = "1990"; state.checkout = null;
      remote.observePause = null; remote.observeEntered = null;
      expect(await hook(id, second).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
      expect((await row(id)).notified_generation).not.toBeNull();
      expect((await receipt(second))?.processed).toBe(true);
      expect((await api.get(id))!.status).toBe("awaiting_customer");
      release(); expect(await one).toEqual({ outcome: "processed" });
      // One observation before the second notification, one after it: the stale answer did not settle the payment.
      expect(remote.observeCalls - before).toBe(2);
      expect((await api.get(id))!.status).toBe("captured");
      expect((await row(id)).notified_generation).toBeNull();
      expect((await row(id)).lease_until).toBeNull();
      expect((await receipt(first))?.processed).toBe(true);
      expect(vi.mocked(logRuntimeEvent)).toHaveBeenCalledWith("info", "payment.reconcile.repeated", expect.objectContaining({ meta: expect.objectContaining({ paymentId: id, repeat: 1 }) }));
      expect(vi.mocked(logRuntimeEvent)).toHaveBeenCalledWith("info", "payment.notification.remembered", expect.anything());
      expect(vi.mocked(logRuntimeEvent)).not.toHaveBeenCalledWith("warn", "payment.notification.refused", expect.anything());
    });

    it("answers a repeat of either delivery as a duplicate and observes nothing", async () => {
      const { id } = await awaiting(); const first = randomUUID(); const second = randomUUID();
      const held = await holdLease(id);
      expect(await hook(id, second).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
      await (await pool()).query("UPDATE phis.payments SET lease_token = NULL, lease_until = NULL WHERE id = $1", [id]);
      expect(await hook(id, first).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
      const before = remote.observeCalls;
      expect(await hook(id, second).receive({ profileKey: "sandbox" })).toEqual({ outcome: "duplicate" });
      expect(await hook(id, first).receive({ profileKey: "sandbox" })).toEqual({ outcome: "duplicate" });
      expect(remote.observeCalls).toBe(before);
      expect(held.generation).toBeGreaterThan(0);
    });

    it("leaves a knock for the maintenance run when its holder is gone, and the next reconciliation answers it", async () => {
      const { api, id } = await awaiting(); const state = remote.states.get(id)!;
      const held = await holdLease(id); const before = remote.observeCalls;
      expect(await hook(id, randomUUID()).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
      expect(remote.observeCalls).toBe(before);
      expect((await row(id)).notified_generation).toBe(held.generation);
      // The holder never comes back: its lease runs out, and the payment is selected.
      state.status = "captured"; state.capturedMinor = "1990"; state.checkout = null;
      await (await pool()).query("UPDATE phis.payments SET lease_until = NOW() - interval '1 second' WHERE id = $1", [id]);
      expect(await candidates()).toContain(id);
      const payment = (await readPhisPayment(await pool(), site.id, id))!;
      await api.reconcile(payment, (await readPhisPaymentProfile(await pool(), site.id, "sandbox"))!);
      expect((await api.get(id))!.status).toBe("captured");
      expect((await row(id)).notified_generation).toBeNull();
      expect(await candidates()).not.toContain(id);
    });

    it("repeats a bounded number of times and leaves the knock standing", async () => {
      const { api, id } = await awaiting(); const before = remote.observeCalls;
      // Every observation is followed by another notification before the holder lets go.
      remote.onObserve = async () => { expect(await hook(id, randomUUID()).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" }); };
      await api.refresh(id);
      remote.onObserve = null;
      expect(remote.observeCalls - before).toBe(PHIS_PAYMENT_KNOCK_REPEATS + 1);
      expect((await row(id)).notified_generation).not.toBeNull();
      expect((await row(id)).lease_until).toBeNull();
      expect(await candidates()).toContain(id);
      const payment = (await readPhisPayment(await pool(), site.id, id))!;
      await api.reconcile(payment, (await readPhisPaymentProfile(await pool(), site.id, "sandbox"))!);
      expect((await row(id)).notified_generation).toBeNull();
    });

    it("keeps an unheld payment as quick as before: one observation, nothing remembered", async () => {
      const { id } = await awaiting(); const before = remote.observeCalls;
      expect(await hook(id).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
      expect(remote.observeCalls - before).toBe(1);
      expect((await row(id)).notified_generation).toBeNull();
    });

    it("still refuses a refresh that meets a held payment: only a notification is remembered", async () => {
      const { api, id } = await awaiting(); await holdLease(id);
      await expect(api.refresh(id)).rejects.toMatchObject({ code: "provider_unavailable" });
      expect((await row(id)).notified_generation).toBeNull();
    });

    it("still answers 503 when the Provider does not answer", async () => {
      const { id } = await awaiting(); const delivery = randomUUID();
      remote.unavailable = true;
      await expect(hook(id, delivery).receive({ profileKey: "sandbox" })).rejects.toMatchObject({ code: "provider_unavailable" });
      remote.unavailable = false;
      expect((await receipt(delivery))?.processed).toBe(false);
      expect(await hook(id, delivery).receive({ profileKey: "sandbox" })).toEqual({ outcome: "processed" });
    });
  });
  it("lists only methods whose pricing features cover the requested policy", async () => {
    const api = await service(); const selector = { basis: "net" as const, tax: "merchant-of-record" as const, discounts: 1, promotionCodes: "none" as const };
    const base = { profileKey: "sandbox", amount: { currency: "CHF", minor: "2000" }, captureMode: "automatic" as const, checkoutKind: "redirect" as const };
    expect(await api.listMethods({ ...base, pricing: selector })).toHaveLength(1);
    for (const unsupported of [{ tax: "stated" as const }, { discounts: 2 }, { promotionCodes: "provider" as const }]) {
      expect(await api.listMethods({ ...base, pricing: { ...selector, ...unsupported } })).toEqual([]);
    }
    await expect(api.create(input({ amount: { currency: "CHF", minor: "2000" }, pricing: netPricing }))).rejects.toMatchObject({ code: "method_unavailable" });
    await expect(api.listMethods({ ...base, pricing: { ...selector, extra: true } as unknown as typeof selector })).rejects.toMatchObject({ code: "invalid_input" });
  });
  it("refuses a policy whose lines, shipping and discounts do not produce the agreed amount", async () => {
    const api = await service(); const pricing = { ...netPricing, promotionCodes: "none" as const };
    await expect(api.create(input({ amount: { currency: "CHF", minor: "1999" }, pricing }))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(api.create(input({ amount: { currency: "CHF", minor: "2000" }, pricing: { ...pricing, lineItems: [...pricing.lineItems, ...pricing.lineItems] } }))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(api.create(input({ pricing: { basis: "final", tax: "none", lineItems: [] } as unknown as PhisPaymentPricing }))).rejects.toMatchObject({ code: "invalid_input" });
  });
  it("accepts provider additions under the policy, measures funds against the total and binds it at capture", async () => {
    const api = await service(); const pricing = { ...netPricing, promotionCodes: "none" as const };
    const result = await api.create(input({ amount: { currency: "CHF", minor: "2000" }, pricing }));
    expect(result.payment.totals).toBeNull(); expect(result.payment.pricing).toEqual(pricing);
    const state = remote.states.get(result.payment.id)!; const id = result.payment.id;
    const customer = { country: "CH", postalCode: "8000", region: null, addressSource: "billing" as const, taxIds: [],
      name: "Ada Muster", line1: "Bahnhofstrasse 1", line2: null, city: "Zürich" };
    state.totals = { total: { currency: "CHF", minor: "2162" }, customer, additions: [
      mor("162", { label: "MwSt", rate: "8.1", jurisdiction: "CH" }), addition("shipping", "500"), addition("discount", "500", { code: "promo-spring" }),
    ], presentment: null, instrumentCountry: null };
    await api.refresh(id); expect((await api.get(id))!.totals).toMatchObject({ total: { minor: "2162" }, frozenAt: null, customer });
    state.status = "captured"; state.capturedMinor = "2162"; state.checkout = null;
    await api.refresh(id);
    const captured = (await api.get(id))!; expect(captured.capturedMinor).toBe("2162"); expect(captured.totals!.frozenAt).not.toBeNull();
    // Consistent arithmetic, but the bound total may not move any more.
    state.totals = { ...state.totals, total: { currency: "CHF", minor: "2161" }, additions: [mor("161"), addition("shipping", "500"), addition("discount", "500", { code: "promo-spring" })] };
    await expect(api.refresh(id)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect((await api.get(id))!.totals!.total.minor).toBe("2162");
    // The customer details are bound with it, the name and address lines included.
    state.totals = captured.totals && { total: captured.totals.total, additions: captured.totals.additions, customer: { ...customer, city: "Bern" }, presentment: null, instrumentCountry: null };
    await expect(api.refresh(id)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect((await api.get(id))!.totals!.customer).toEqual(customer);
    // What the customer saw in their own currency may arrive after the total bound: informational, never compared.
    state.totals = captured.totals && { total: captured.totals.total, additions: captured.totals.additions, customer: captured.totals.customer, presentment: { currency: "EUR", minor: "2290" },
      instrumentCountry: null };
    await api.refresh(id);
    expect((await api.get(id))!.totals).toMatchObject({ total: { minor: "2162" }, presentment: { currency: "EUR", minor: "2290" } });
    // So may the card's issuing country: location evidence, never part of what binds.
    state.totals = { ...state.totals!, instrumentCountry: "DE" };
    await api.refresh(id);
    expect((await api.get(id))!.totals).toMatchObject({ total: { minor: "2162" }, instrumentCountry: "DE" });
    // A presentment in the payment's own currency is no conversion and is refused.
    state.totals = { ...state.totals!, presentment: { currency: "CHF", minor: "2162" } };
    await expect(api.refresh(id)).rejects.toMatchObject({ code: "provider_unavailable" });
    state.totals = { ...state.totals, presentment: null };
    const refund = await api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "1081", reason: "Half" });
    state.refunds[0]!.additions = [mor("81", { label: "MwSt" })];
    await api.refresh(id); expect((await api.getRefund(refund.refund!.id))!.additions).toEqual([mor("81", { label: "MwSt" })]);
    expect((await api.getRefund(refund.refund!.id))!.taxTransactionId).toBeNull();
    // How a refund's tax is reversed is asked only under `stated`.
    await expect(api.refund({ paymentId: id, idempotencyKey: randomUUID(), minor: "100", reason: "Tax", tax: "all" })).rejects.toMatchObject({ code: "invalid_input" });
  });
  it("refuses additions the policy did not allow, missing stated discounts and settled funds without a total", async () => {
    const api = await service();
    const fixed = await api.create(input()); const fixedState = remote.states.get(fixed.payment.id)!;
    fixedState.totals = { total: { currency: "CHF", minor: "2151" }, additions: [mor("161")], customer: null, presentment: null, instrumentCountry: null };
    await expect(api.refresh(fixed.payment.id)).rejects.toMatchObject({ code: "provider_unavailable" });
    const pricing = { ...netPricing, promotionCodes: "none" as const };
    const result = await api.create(input({ amount: { currency: "CHF", minor: "2000" }, pricing })); const state = remote.states.get(result.payment.id)!;
    const shipping = addition("shipping", "500"); const stated = addition("discount", "500", { code: "promo-spring" });
    for (const totals of [
      { total: { currency: "CHF", minor: "2000" }, additions: [shipping], customer: null, presentment: null, instrumentCountry: null },
      { total: { currency: "CHF", minor: "1900" }, additions: [shipping, stated, addition("discount", "100", { code: "WELCOME" })], customer: null, presentment: null, instrumentCountry: null },
      { total: { currency: "CHF", minor: "2162" }, additions: [mor("162", { flags: PhisPaymentAdditionFlag.Inclusive }), shipping, stated], customer: null, presentment: null, instrumentCountry: null },
      // Under Merchant of Record the Provider owes the tax; a tax the merchant collects is not its to add.
      { total: { currency: "CHF", minor: "2162" }, additions: [addition("tax", "162"), shipping, stated], customer: null, presentment: null, instrumentCountry: null },
      { total: { currency: "CHF", minor: "2163" }, additions: [mor("162"), shipping, stated], customer: null, presentment: null, instrumentCountry: null },
      // The card's country is evidence spelled as ISO, or null; it must be stated.
      { total: { currency: "CHF", minor: "2162" }, additions: [mor("162"), shipping, stated], customer: null, presentment: null, instrumentCountry: "che" },
      { total: { currency: "CHF", minor: "2162" }, additions: [mor("162"), shipping, stated], customer: null, presentment: null },
    ] as PhisPaymentProviderObservation["totals"][]) {
      state.totals = totals; await expect(api.refresh(result.payment.id)).rejects.toMatchObject({ code: "provider_unavailable" });
      expect((await api.get(result.payment.id))!.totals).toBeNull();
    }
    state.totals = null; state.status = "captured"; state.capturedMinor = "2000"; state.checkout = null;
    await expect(api.refresh(result.payment.id)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect((await api.get(result.payment.id))!.status).toBe("awaiting_customer");
  });
  it("ends a checkout when the consumer says, within what the method declares, and refuses any other end", async () => {
    const api = await service();
    const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
    // A method that declares no end cannot be given one.
    await expect(api.create(input({ expiresAt: at(3600) }))).rejects.toMatchObject({ code: "unsupported_operation" });
    remote.checkoutExpiry = { minSeconds: 1800, maxSeconds: 86_400 }; remote.lastCreate = null;
    try {
      for (const expiresAt of [at(600), at(90_000), at(-60), "tomorrow", "2026-11-22 10:00:00", "2026-11-22T10:00:00", 1_800_000_000]) {
        await expect(api.create(input({ expiresAt }))).rejects.toMatchObject({ code: "invalid_input" });
      }
      expect(remote.lastCreate).toBeNull();
      // An offset is an instant like any other; Core sends it in UTC.
      const hour = new Date(Date.now() + 3_600_000);
      const local = new Date(hour.getTime() + 3_600_000).toISOString().replace("Z", "+01:00");
      const args = input({ expiresAt: local });
      const result = await api.create(args);
      expect(remote.lastCreate).toMatchObject({ paymentId: result.payment.id, expiresAt: hour.toISOString() });
      expect(result.payment.status).toBe("awaiting_customer");
      expect((await api.create(args)).operation.id).toBe(result.operation.id);
      await expect(api.create({ ...args, expiresAt: at(7200) })).rejects.toMatchObject({ code: "idempotency_conflict" });
      // Without an end nothing is sent, as before.
      await api.create(input());
      expect(remote.lastCreate).not.toHaveProperty("expiresAt");
    } finally { remote.checkoutExpiry = null; remote.lastCreate = null; }
  });
  it("hands the payer's e-mail to the Provider only where the consumer stated one, and keeps it in the idempotent request", async () => {
    const api = await service(); remote.lastCreate = null;
    try {
      for (const customerEmail of ["", "ada", "ada muster@example.ch", `${"a".repeat(309)}@example.com`, 7]) {
        await expect(api.create(input({ customerEmail }))).rejects.toMatchObject({ code: "invalid_input" });
      }
      expect(remote.lastCreate).toBeNull();
      const args = input({ customerEmail: "Ada.Muster@example.ch" });
      const result = await api.create(args);
      expect(remote.lastCreate).toMatchObject({ paymentId: result.payment.id, customerEmail: "Ada.Muster@example.ch" });
      expect((await api.create(args)).operation.id).toBe(result.operation.id);
      await expect(api.create({ ...args, customerEmail: "other@example.ch" })).rejects.toMatchObject({ code: "idempotency_conflict" });
      await expect(api.create({ ...args, customerEmail: null })).rejects.toMatchObject({ code: "idempotency_conflict" });
      // Never read back: the payment the consumer is answered carries no e-mail.
      expect(JSON.stringify(result.payment)).not.toContain("Ada.Muster");
      for (const customerEmail of [undefined, null]) {
        await api.create(input({ customerEmail }));
        expect(remote.lastCreate).not.toHaveProperty("customerEmail");
      }
    } finally { remote.lastCreate = null; }
  });
  it("hands the checkout appearance to the Provider unchanged only where stated, and keeps it in the idempotent request", async () => {
    const api = await service(); remote.lastCreate = null;
    try {
      for (const appearance of [{ backgroundColor: "#fff" }, { buttonColor: "transparent" }, { borderStyle: "square" }, { extra: "#112233" }, 7]) {
        await expect(api.create(input({ appearance } as never))).rejects.toMatchObject({ code: "invalid_input" });
      }
      expect(remote.lastCreate).toBeNull();
      const appearance = { backgroundColor: "#F3F4F6", buttonColor: "#112233" };
      const args = input({ appearance });
      const result = await api.create(args);
      expect(remote.lastCreate).toMatchObject({ paymentId: result.payment.id, appearance });
      expect((await api.create(args)).operation.id).toBe(result.operation.id);
      await expect(api.create({ ...args, appearance: { ...appearance, buttonColor: "#000000" } })).rejects.toMatchObject({ code: "idempotency_conflict" });
      await api.create(input());
      expect(remote.lastCreate).not.toHaveProperty("appearance");
    } finally { remote.lastCreate = null; }
  });
  it("records each currency per declared policy beside the others, reads the features from the recording and asks again at most once a minute", async () => {
    const pool = await requirePhiTestDatabase();
    const policy = { requires: [], jobs: [], events: [] };
    let profile = await writePhisPaymentProfile(pool, site.id, providerBinding.addonId, {
      key: "reach", providerKey: "@pgtest/payment-provider/test", mode: "test", credentialReferences: {}, observers: [],
      grants: [{ consumerAddonId: CONSUMER, operations: ["read"], merchantActions: { capture: policy, cancel: policy, refund: policy, profileRefresh: policy } }],
    }, false);
    const asked: { currency: string; tax: string; usage: string | undefined }[] = [];
    let countries = ["CH", "DE"];
    let failing = false;
    const every = { units: ["day", "week", "month", "year"], maxDays: null };
    const provider = { async probe(input: Parameters<PhisPaymentProviderV1["probe"]>[0]) {
      asked.push({ currency: input.amount.currency, tax: input.pricing.tax, usage: input.usage });
      if (failing) throw new Error("Provider is unavailable");
      const merchant = input.pricing.tax === "merchant-of-record";
      return { merchantIdentity: "acct_test", mode: "test" as const, methods: [
        { methodKey: "card", title: "Card", features: { captureModes: ["automatic"], checkoutKinds: ["redirect"], flags: 14, currency: TEST_CURRENCY_FEATURES, reach: TEST_OPEN_REACH,
          collection: { automatic: null, paymentRequest: every, providerManaged: null },
          pricing: testPricingFeatures({ tax: ["none", "merchant-of-record"], collectsCustomerDetails: true,
            merchantOfRecord: { countries, taxCategories: ["digital-goods"], businessTaxIds: ["charge"] } }) } },
        ...(merchant ? [] : [{ methodKey: "local", title: "Local", features: { captureModes: ["automatic"], checkoutKinds: ["redirect"], flags: 14, currency: TEST_CURRENCY_FEATURES,
          reach: { customerCountries: ["CH"], minMinor: "50", maxMinor: "500000" }, pricing: testPricingFeatures() } }]),
      ] };
    } } as unknown as PhisPaymentProviderV1;
    const engine = (unauthenticated = false, merchant = true) => new PhisPaymentEngine({ pool, scope: { siteId: site.id, siteKey: site.key, consumerAddonId: CONSUMER },
      signal: new AbortController().signal, publicBaseUrl: async () => `https://${site.key}.invalid`, resolveProvider: async () => provider,
      merchantAuthorized: async () => merchant, unauthenticated });
    const recorded = await recordPhisPaymentProfileFeatures(pool, profile, "acct_test", "test", "CHF", []);
    await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "reach"))!, true);
    profile = (await readPhisPaymentProfile(pool, site.id, "reach"))!;
    expect(Object.keys(profile.features!)).toEqual(["CHF"]);
    expect(profile.features!.CHF).toEqual(recorded);
    expect(new Date(recorded.probedAt).toISOString()).toBe(recorded.probedAt);

    // A hook reads the recording and asks nobody; it may not ask again.
    expect(await engine(true).profileFeatures({ profileKey: "reach", currency: "CHF" })).toEqual({ currency: "CHF", probedAt: recorded.probedAt, policies: [] });
    expect(await engine(true).profileFeatures({ profileKey: "reach", currency: "EUR" })).toBeNull();
    await expect(engine(true).refreshProfileFeatures({ profileKey: "reach", currencies: ["CHF"] })).rejects.toMatchObject({ code: "forbidden" });
    await expect(engine(false, false).refreshProfileFeatures({ profileKey: "reach", currencies: ["CHF"] })).rejects.toMatchObject({ code: "forbidden" });
    asked.length = 0;

    // Asked a moment ago (the recording above): too soon.
    await expect(engine().refreshProfileFeatures({ profileKey: "reach", currencies: ["CHF"] })).rejects.toMatchObject({ code: "rate_limited" });
    expect(asked).toEqual([]);

    const ago = () => pool.query("UPDATE phis.payment_profiles SET probed_at = NOW() - INTERVAL '2 minutes' WHERE site_id = $1 AND key = 'reach'", [site.id]);
    await ago(); countries = ["CH", "DE", "FR"];
    const refreshed = await engine().refreshProfileFeatures({ profileKey: "reach", currencies: ["EUR", "CHF"] });
    // Every currency: final/none first, then merchant-of-record, the policy the card declares, each in both usages.
    expect(asked).toEqual(["EUR", "CHF"].flatMap(currency => [
      { currency, tax: "none", usage: undefined }, { currency, tax: "none", usage: "recurring" },
      { currency, tax: "merchant-of-record", usage: undefined }, { currency, tax: "merchant-of-record", usage: "recurring" }]));
    expect(refreshed.map(entry => [entry.currency, entry.policies.map(p => `${p.basis}/${p.tax}`)])).toEqual([
      ["EUR", ["final/none", "final/merchant-of-record"]], ["CHF", ["final/none", "final/merchant-of-record"]]]);
    expect(refreshed[1]!.policies[1]!.merchantOfRecord?.countries).toEqual(["CH", "DE", "FR"]);
    expect(refreshed[1]!.policies[0]!.collection).toEqual({ automatic: null, paymentRequest: every, providerManaged: null });
    // The policy's reach joins its methods': the card states no limit, so neither does the policy; under merchant-of-record only the card is there.
    expect(refreshed[1]!.policies[0]!.reach).toEqual({ customerCountries: null, minMinor: null, maxMinor: null });
    expect(refreshed[1]!.policies[1]!.reach).toEqual(TEST_OPEN_REACH);
    profile = (await readPhisPaymentProfile(pool, site.id, "reach"))!;
    expect(Object.keys(profile.features!).sort()).toEqual(["CHF", "EUR"]);
    expect(profile.revision).toBe(2);
    expect(await engine(true).profileFeatures({ profileKey: "reach", currency: "EUR" })).toEqual(refreshed[0]);
    // What a hook is told of the modes, from that recording.
    expect(await engine(true).chooseCollection({ profileKey: "reach", currency: "CHF", pricing: { basis: "final", tax: "merchant-of-record", discounts: 0, promotionCodes: "none" },
      interval: { unit: "year", count: 1 }, modes: ["automatic", "payment-request"] })).toEqual({ mode: "payment-request", features: every });
    expect(await engine(true).chooseCollection({ profileKey: "reach", currency: "CHF", pricing: { basis: "final", tax: "none", discounts: 0, promotionCodes: "none" },
      interval: { unit: "year", count: 1 }, modes: ["automatic"] })).toBeNull();
    await expect(engine().refreshProfileFeatures({ profileKey: "reach", currencies: ["CHF"] })).rejects.toMatchObject({ code: "rate_limited" });

    // Two at once ask once.
    await ago(); asked.length = 0;
    const both = await Promise.allSettled([engine().refreshProfileFeatures({ profileKey: "reach", currencies: ["CHF"] }), engine().refreshProfileFeatures({ profileKey: "reach", currencies: ["CHF"] })]);
    expect(both.filter(entry => entry.status === "fulfilled")).toHaveLength(1);
    expect(both.find(entry => entry.status === "rejected")).toMatchObject({ reason: { code: "rate_limited" } });
    expect(asked).toHaveLength(4);

    // A Provider that fails leaves what was recorded.
    await ago(); failing = true;
    const before = (await readPhisPaymentProfile(pool, site.id, "reach"))!.features;
    await expect(engine().refreshProfileFeatures({ profileKey: "reach", currencies: ["CHF"] })).rejects.toMatchObject({ code: "provider_unavailable" });
    expect((await readPhisPaymentProfile(pool, site.id, "reach"))!.features).toEqual(before);
    await expect(engine().refreshProfileFeatures({ profileKey: "reach", currencies: ["CHF"] })).rejects.toMatchObject({ code: "rate_limited" });
  });
  it("lists the profiles whose grant for the consumer holds read, with their state, by key", async () => {
    const pool = await requirePhiTestDatabase();
    const policy = { requires: [], jobs: [], events: [] };
    const merchantActions = { capture: policy, cancel: policy, refund: policy };
    const draft = (key: string, grants: unknown[]) => ({ key, providerKey: "@pgtest/payment-provider/test", mode: "test" as const, credentialReferences: {}, observers: [], grants } as PhisPaymentProfileDraft);
    await writePhisPaymentProfile(pool, site.id, providerBinding.addonId, draft("list-b", [{ consumerAddonId: CONSUMER, operations: ["read", "create"], merchantActions }]), false);
    await writePhisPaymentProfile(pool, site.id, providerBinding.addonId, draft("list-a", [{ consumerAddonId: "@pgtest/other-consumer", operations: ["read"], merchantActions },
      { consumerAddonId: CONSUMER, operations: ["read"], merchantActions }]), false);
    await writePhisPaymentProfile(pool, site.id, providerBinding.addonId, draft("list-c", [{ consumerAddonId: CONSUMER, operations: ["create"], merchantActions }]), false);
    await writePhisPaymentProfile(pool, site.id, providerBinding.addonId, draft("list-d", [{ consumerAddonId: "@pgtest/other-consumer", operations: ["read"], merchantActions }]), false);
    const b = (await readPhisPaymentProfile(pool, site.id, "list-b"))!;
    await recordPhisPaymentProfileFeatures(pool, b, "acct_test", "test", "CHF", []);
    await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "list-b"))!, true);
    await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "list-a"))!, false, true);
    const engine = (unauthenticated: boolean) => new PhisPaymentEngine({ pool, scope: { siteId: site.id, siteKey: site.key, consumerAddonId: CONSUMER },
      signal: new AbortController().signal, publicBaseUrl: async () => `https://${site.key}.invalid`, resolveProvider: async () => { throw new Error("not asked"); },
      merchantAuthorized: async () => false, unauthenticated });
    const listed = (await engine(false).listProfiles()).filter(entry => entry.profileKey.startsWith("list-"));
    expect(listed).toEqual([
      { profileKey: "list-a", providerKey: "@pgtest/payment-provider/test", providerAddonId: providerBinding.addonId, mode: "test", state: "retired" },
      { profileKey: "list-b", providerKey: "@pgtest/payment-provider/test", providerAddonId: providerBinding.addonId, mode: "test", state: "enabled" },
    ]);
    await expect(engine(true).listProfiles()).rejects.toMatchObject({ code: "forbidden" });
    await writePhisPaymentProfile(pool, site.id, providerBinding.addonId, draft("list-b", [{ consumerAddonId: CONSUMER, operations: ["read", "create"], merchantActions }]), true);
    expect((await engine(false).listProfiles()).find(entry => entry.profileKey === "list-b")?.state).toBe("disabled");
  });
  it("names its consumer, carries no tax transaction, hands the Provider no stated tax, and refuses stated until Core calculates tax", async () => {
    const api = await service(); remote.lastCreate = null;
    const result = await api.create(input());
    expect(result.payment).toMatchObject({ consumerAddonId: CONSUMER, taxTransactionId: null });
    expect(remote.lastCreate).toMatchObject({ statedTaxes: null });
    const customer = { country: "CH", postalCode: "8000", region: null, addressSource: "billing" as const, taxIds: [], name: null, line1: null, line2: null, city: null };
    const stated = { ...netPricing, tax: "stated", promotionCodes: "none", customer, taxes: { profileKey: "ch-rates", calculationId: "calc-1", businessTaxIds: "charge" } } as PhisPaymentPricing;
    remote.lastCreate = null;
    await expect(api.create(input({ amount: { currency: "CHF", minor: "2000" }, pricing: stated }))).rejects.toMatchObject({ code: "tax_unavailable" });
    expect(remote.lastCreate).toBeNull();
  });
  it("offers a method only for an amount its reach takes, at listing and at create", async () => {
    const api = await service();
    const base = { profileKey: "sandbox", captureMode: "automatic" as const, checkoutKind: "redirect" as const, pricing: { basis: "final" as const, tax: "none" as const, discounts: 0, promotionCodes: "none" as const } };
    remote.reach = { customerCountries: ["CH"], minMinor: "50", maxMinor: "5000" };
    try {
      expect(await api.listMethods({ ...base, amount: { currency: "CHF", minor: "5000" } })).toHaveLength(1);
      expect(await api.listMethods({ ...base, amount: { currency: "CHF", minor: "5001" } })).toEqual([]);
      expect(await api.listMethods({ ...base, amount: { currency: "CHF", minor: "49" } })).toEqual([]);
      expect((await api.listMethods({ ...base, amount: { currency: "CHF", minor: "1990" } }))[0]!.features.reach).toEqual(remote.reach);
      await expect(api.create(input({ amount: { currency: "CHF", minor: "6000" } }))).rejects.toMatchObject({ code: "method_unavailable" });
    } finally { remote.reach = { ...TEST_OPEN_REACH }; }
  });
  it("lets an observer read and hear of every payment of the profile it observes, and nothing else", async () => {
    const pool = await requirePhiTestDatabase();
    const OBSERVER = "@pgtest/payment-observer";
    await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
      VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [OBSERVER]);
    await pool.query(`INSERT INTO phis.site_server_addons (site_id, addon_id, flags, configuration_status) VALUES ($1, $2, 1, 'ready')
      ON CONFLICT (site_id, addon_id) DO UPDATE SET flags = 1, configuration_status = 'ready'`, [site.id, OBSERVER]);
    try {
      const mine = await (await service()).create(input());
      const theirs = await (await service(site, OTHER_CONSUMER)).create(input());
      const observer = await service(site, OBSERVER);
      // Not yet granted: nothing to read, no profile named.
      expect(await observer.get(mine.payment.id)).toBeNull();
      await expect(observer.listPayments({ profileKey: "sandbox" })).rejects.toMatchObject({ code: "not_found" });
      expect((await observer.listProfiles()).map(entry => entry.profileKey)).not.toContain("sandbox");

      const profile = (await readPhisPaymentProfile(pool, site.id, "sandbox"))!;
      await pool.query(`UPDATE phis.payment_profiles SET draft = jsonb_set(draft, '{observers}', $3::jsonb) WHERE site_id = $1 AND key = $2`,
        [site.id, profile.key, JSON.stringify([{ observerAddonId: OBSERVER }])]);
      expect((await observer.get(mine.payment.id))?.consumerAddonId).toBe(CONSUMER);
      expect((await observer.get(theirs.payment.id))?.consumerAddonId).toBe(OTHER_CONSUMER);
      expect((await observer.listProfiles()).map(entry => entry.profileKey)).toContain("sandbox");
      // Reading is all: no command, no operation.
      expect(await observer.getOperation(mine.operation.id)).toBeNull();
      await expect(observer.cancel({ paymentId: mine.payment.id, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "not_found" });

      // Every consumer's payments, newest first, page by page; a consumer lists only its own.
      const pages: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { payments: readonly { id: string; createdAt?: string }[]; cursor: string | null } = await observer.listPayments({ profileKey: "sandbox", cursor, limit: 1 });
        pages.push(...page.payments.map(payment => payment.id)); cursor = page.cursor;
      } while (cursor);
      const { rows } = await pool.query<{ id: string }>("SELECT id::text AS id FROM phis.payments WHERE site_id = $1 AND profile_key = 'sandbox' ORDER BY created_at DESC, id DESC", [site.id]);
      expect(pages).toEqual(rows.map(row => row.id));
      const own = await (await service()).listPayments({ profileKey: "sandbox", limit: 100 });
      expect(own.payments.every(payment => payment.consumerAddonId === CONSUMER)).toBe(true);
      expect(own.payments.map(payment => payment.id)).toContain(mine.payment.id);
      await expect(observer.listPayments({ profileKey: "sandbox", limit: 101 })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(observer.listPayments({ profileKey: "sandbox", cursor: "not-a-cursor" })).rejects.toMatchObject({ code: "invalid_input" });

      // The payment facts reach the observer beside the consumer, once each.
      await pool.query("DELETE FROM phis.addon_event_outbox WHERE site_id = $1 AND addon_id = $2", [site.id, OBSERVER]);
      const changed = remote.states.get(theirs.payment.id)!; changed.status = "captured"; changed.capturedMinor = "1990"; changed.checkout = null;
      await (await service(site, OTHER_CONSUMER)).refresh(theirs.payment.id);
      const events = await pool.query<{ addon_id: string }>(`SELECT addon_id FROM phis.addon_event_outbox
        WHERE site_id = $1 AND payment_id = $2 AND event = 'payment.changed' AND addon_id IN ($3, $4) AND created_at > NOW() - INTERVAL '1 minute'`, [site.id, theirs.payment.id, OBSERVER, OTHER_CONSUMER]);
      expect(events.rows.filter(row => row.addon_id === OBSERVER)).toHaveLength(1);
      expect(events.rows.some(row => row.addon_id === OTHER_CONSUMER)).toBe(true);

      // Withdrawn, it reads nothing further.
      await pool.query(`UPDATE phis.payment_profiles SET draft = jsonb_set(draft, '{observers}', '[]'::jsonb) WHERE site_id = $1 AND key = 'sandbox'`, [site.id]);
      expect(await observer.get(theirs.payment.id)).toBeNull();
    } finally {
      await pool.query(`UPDATE phis.payment_profiles SET draft = jsonb_set(draft, '{observers}', '[]'::jsonb) WHERE site_id = $1 AND key = 'sandbox'`, [site.id]);
      await pool.query("DELETE FROM phis.addon_event_outbox WHERE addon_id = $1", [OBSERVER]);
      await pool.query("DELETE FROM phis.site_server_addons WHERE addon_id = $1", [OBSERVER]);
      await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [OBSERVER]);
    }
  });
  it("retired profiles reject new payments and preserve access to existing evidence", async () => {
    const api = await service(); const args = input(); const result = await api.create(args); const pool = await requirePhiTestDatabase();
    const profile = (await readPhisPaymentProfile(pool, site.id, "sandbox"))!;
    await setPhisPaymentProfileEnabled(pool, profile, false, true);
    await expect(api.create(input())).rejects.toMatchObject({ code: "profile_unavailable" });
    expect(await api.get(result.payment.id)).not.toBeNull();
    expect((await api.create(args)).operation.id).toBe(result.operation.id);
    await api.refresh(result.payment.id);
  });
});
