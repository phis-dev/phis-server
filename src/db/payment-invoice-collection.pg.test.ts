import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PhisPaymentSubscriptionFlag, type PhisPaymentCollection, type PhisPaymentPricing, type PhisPaymentSubscription } from "@phis/contracts/payments";
import { PhisEntitlementStateFlag } from "@phis/contracts/entitlements";
import type { PhisProductId } from "@phis/contracts/products";
import { PhisPaymentEngine } from "@/lib/payments/engine";
import { addPhisPaymentIntervals } from "@/lib/payments/schedule";
import { readPhisPaymentProfile, recordPhisPaymentProfileFeatures, setPhisPaymentProfileEnabled, writePhisPaymentProfile } from "./payments.mts";
import { syncPhisPaymentSubscriptionPeriodDocument } from "./payment-subscriptions.mts";
import { ensureEntitlementSubject, findEntitlementSubject, grantEntitlement, readEntitlementState } from "./entitlements.mts";
import { registerProduct, setProductState } from "./products.mts";
import { normalizePhisProductDraft } from "../lib/addons/product-draft.ts";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import { closePhiTestPool, createPhiTestSite, createPhiTestUser, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";
import { StoringProvider } from "../../test/pg/payment-storing-provider";

vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));
const PROVIDER = "@pgtest/invoice-provider";
const CONSUMER = "@pgtest/invoice-consumer";
const SUPPLIER = "@pgtest/invoice-supplier";
const DAY = 86_400_000;
const YEAR = { unit: "year", count: 1 } as const;
const FINAL: PhisPaymentPricing = { basis: "final", tax: "none" };
const INVOICE: PhisPaymentCollection = { mode: "invoice", leadDays: 30, dueDays: 20 };

/**
 * The collection mode `invoice` (payments:v1, C04): a subscription staff start without a checkout, each period
 * asked for by an invoice of billing:v1 that Core links to it, its grace counted from that invoice's due date,
 * and settled by the paid invoice. The schedule is driven by hand, the invoices are fixture rows.
 */
describe("subscriptions collected by invoice", () => {
  let site: PhiTestSite;
  let subject: string;
  let subjectId: number;
  const remote = new StoringProvider();

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("invoice-collection");
    for (const addon of [PROVIDER, CONSUMER]) await pool.query(`INSERT INTO phis.server_addons
      (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
      VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);
    const policy = { requires: [], jobs: [], events: [] };
    const profile = await writePhisPaymentProfile(pool, site.id, PROVIDER, {
      key: "sandbox", providerKey: `${PROVIDER}/test`, mode: "test", credentialReferences: {}, observers: [], grants: [
        { consumerAddonId: CONSUMER, operations: ["read", "create", "subscription-read", "subscription-create", "subscription-cancel", "subscription-change"],
          merchantActions: { capture: policy, cancel: policy, refund: policy, subscriptionEnd: policy, subscriptionPrice: policy } },
      ],
    }, false);
    await recordPhisPaymentProfileFeatures(pool, profile, "acct_stored", "test", "CHF", []);
    await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "sandbox"))!, true);
    subjectId = (await findEntitlementSubject(pool, site.id, subject = await ensureEntitlementSubject(pool, site.id, await createPhiTestUser(site))))!.id;
    await registerProduct(pool, { siteId: site.id, supplier: SUPPLIER, listeners: [], draft: normalizePhisProductDraft({ key: "hosting", type: "service", title: "Hosting", summary: "" }) });
    await setProductState(pool, { siteId: site.id, supplier: SUPPLIER, key: "hosting", state: "active", listeners: [], providers: () => [] });
  });
  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    // Fixture-only teardown; the product deliberately exposes no financial purge.
    for (const table of ["addon_event_outbox", "entitlements", "billing_documents", "payment_subscription_changes"]) {
      await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
    }
    await pool.query("DELETE FROM phis.payment_subscription_periods WHERE subscription_id IN (SELECT id FROM phis.payment_subscriptions WHERE site_id = $1)", [site.id]);
    await pool.query("DELETE FROM phis.payment_subscriptions WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.payment_profiles WHERE site_id = $1", [site.id]);
    for (const addon of [PROVIDER, CONSUMER]) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await dropPhiTestSites(); await closePhiTestPool();
  });

  async function service() {
    return new PhisPaymentEngine({ pool: await requirePhiTestDatabase(), scope: { siteId: site.id, siteKey: site.key, consumerAddonId: CONSUMER },
      signal: new AbortController().signal, publicBaseUrl: async () => `https://${site.key}.invalid`, resolveProvider: async () => remote, merchantAuthorized: async () => true });
  }
  const terms = (minor: string, description = "Hosting, one year") => ({ amount: { currency: "CHF", minor }, pricing: FINAL, description });
  function agreement(overrides = {}) {
    return { profileKey: "sandbox", reference: `sub-${randomUUID()}`, idempotencyKey: randomUUID(), payerReference: `payer-${randomUUID()}`, interval: YEAR,
      recurring: terms("12000"), first: terms("15000", "Hosting, first year and setup"), collection: INVOICE, graceDays: 14,
      methodKey: null, checkoutKind: "redirect" as const, returnPath: "/never", ...overrides };
  }
  const read = async (api: PhisPaymentEngine, id: string) => (await api.getSubscription(id)) as PhisPaymentSubscription;
  const periods = async (api: PhisPaymentEngine, id: string) => [...await api.listSubscriptionPeriods(id)].sort((a, b) => a.index - b.index);

  /** An invoice of billing:v1 naming the period, as its issuer leaves it: available, with a due date and a payment state. */
  async function invoice(subscriptionId: string, periodIndex: number, input: { dueAt: string; paidAt?: string; currency?: string; status?: string; issuedAt?: string }) {
    const pool = await requirePhiTestDatabase();
    const id = randomUUID();
    const issuedAt = input.issuedAt ?? new Date().toISOString();
    await pool.query(`INSERT INTO phis.billing_documents (id, site_id, kind, label, issuer_kind, issuer_name, source_kind, source_addon_id, consumer_addon_id, reference,
        subscription_id, period_index, issued_at, currency, total_minor, status, payment_state, due_at, retain_until)
      VALUES ($1, $2, 'invoice', 'Hosting', 'merchant', 'Phisys AG', 'addon', $3, $3, 'sub', $4, $5, $6, $7, 15000, $8, $9::jsonb, $10, NOW() + INTERVAL '10 years')`,
    [id, site.id, CONSUMER, subscriptionId, periodIndex, issuedAt, input.currency ?? "CHF", input.status ?? "available",
      JSON.stringify(input.paidAt ? { state: "paid", paidMinor: "15000", at: input.paidAt } : { state: "open", paidMinor: "0", at: issuedAt }), input.dueAt]);
    return id;
  }
  const sync = async (subscriptionId: string, periodIndex: number) => withPoolTransaction(await requirePhiTestDatabase(), db =>
    syncPhisPaymentSubscriptionPeriodDocument(db, { siteId: site.id, subscriptionId, periodIndex, entitlementListeners: () => [] }));

  it("is chosen only when the consumer lists it, last, for every interval and without a Provider's word", async () => {
    const api = await service();
    const choose = (modes: PhisPaymentCollection["mode"][]) => api.chooseCollection({ profileKey: "sandbox", currency: "CHF", pricing: { basis: "final", tax: "none", discounts: 0,
      promotionCodes: "none" }, interval: YEAR, modes });
    expect(await choose(["invoice"])).toEqual({ mode: "invoice", features: { units: ["day", "week", "month", "year"], maxDays: null } });
    expect(await choose(["automatic", "payment-request"])).toBeNull();
    await expect(choose(["invoice", "invoice", "automatic", "payment-request", "provider-managed"])).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("starts at once without a payment or a checkout, with its first period open for an invoice", async () => {
    const api = await service();
    const input = agreement();
    const before = Date.now();
    const created = await api.createSubscription(input);
    expect(created.payment).toBeNull();
    expect(created.subscription).toMatchObject({ status: "active", period: null, collection: INVOICE, storedMethodId: null,
      flags: PhisPaymentSubscriptionFlag.CustomerActionRequired });
    expect(Date.parse(created.subscription.term!.startsAt)).toBeGreaterThanOrEqual(before - 1000);
    const [first] = await periods(api, created.subscription.id);
    expect(first).toMatchObject({ index: 0, status: "open", amount: { minor: "15000" }, paymentIds: [], documentId: null, requestedAt: null });
    expect(first!.graceEndsAt).toBe(new Date(Date.parse(first!.startsAt) + 14 * DAY).toISOString());
    // Without an invoice the period is overdue for nobody: the schedule next looks when its grace ends.
    expect(created.subscription.nextChargeAt).toBe(first!.graceEndsAt);
    // The same key answers the same subscription, and no checkout field is read.
    const again = await api.createSubscription({ ...input, methodKey: "card", checkoutKind: "popup" as never, returnPath: "/elsewhere" });
    expect(again).toEqual({ subscription: await read(api, created.subscription.id), payment: null });
    // The invoice term is 0 to 90 days, the lead 0 to 30.
    for (const collection of [{ ...INVOICE, dueDays: 91 }, { ...INVOICE, dueDays: -1 }, { ...INVOICE, leadDays: 31 }, { mode: "invoice", leadDays: 30 }, { ...INVOICE, dunning: {} }]) {
      await expect(api.createSubscription(agreement({ collection })), JSON.stringify(collection)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect((await api.createSubscription(agreement({ collection: { mode: "invoice", leadDays: 0, dueDays: 0 } }))).subscription.collection).toEqual({ mode: "invoice", leadDays: 0, dueDays: 0 });
    expect((await api.createSubscription(agreement({ collection: { mode: "invoice", leadDays: 0, dueDays: 90 } }))).subscription.collection).toMatchObject({ dueDays: 90 });
  });

  it("links the period's invoice, counts its grace from that invoice's due date and a bound entitlement with it", async () => {
    const api = await service();
    const pool = await requirePhiTestDatabase();
    const { subscription } = await api.createSubscription(agreement());
    const product = `${SUPPLIER}:hosting` as PhisProductId;
    await grantEntitlement(pool, { siteId: site.id, subjectId, product, source: CONSUMER, reference: subscription.reference, startsAt: null, endsAt: null,
      quantity: null, counted: false, subscriptionId: subscription.id, listeners: [] });
    // Nothing paid yet: it counts from the start, through the first period's grace.
    const [opened] = await periods(api, subscription.id);
    expect(await readEntitlementState(pool, { siteId: site.id, subjectId, product })).toMatchObject({ flags: PhisEntitlementStateFlag.Entitled | PhisEntitlementStateFlag.Renews,
      until: opened!.graceEndsAt, paidUntil: null });

    // A pending invoice is not linked; an available one is, in the period's currency only.
    await invoice(subscription.id, 0, { dueAt: new Date(Date.now() + 20 * DAY).toISOString(), status: "pending" });
    await invoice(subscription.id, 0, { dueAt: new Date(Date.now() + 20 * DAY).toISOString(), currency: "EUR" });
    expect(await sync(subscription.id, 0)).toBe(false);
    const dueAt = new Date(Date.now() + 20 * DAY).toISOString();
    const document = await invoice(subscription.id, 0, { dueAt });
    expect(await sync(subscription.id, 0)).toBe(true);
    expect(await sync(subscription.id, 0)).toBe(false);
    const [linked] = await periods(api, subscription.id);
    expect(linked).toMatchObject({ status: "open", documentId: document, graceEndsAt: new Date(Date.parse(dueAt) + 14 * DAY).toISOString() });
    expect(await readEntitlementState(pool, { siteId: site.id, subjectId, product })).toMatchObject({ until: linked!.graceEndsAt });
    // The consumer is told of the link, with the period's index; the schedule looks again at once.
    const { rows } = await pool.query<{ period: string }>(`SELECT payload->>'periodIndex' AS period FROM phis.addon_event_outbox
      WHERE subscription_id = $1 AND event = 'payment.changed' ORDER BY id DESC LIMIT 1`, [subscription.id]);
    expect(rows[0]!.period).toBe("0");
    expect(Date.parse((await read(api, subscription.id)).nextChargeAt!)).toBeLessThanOrEqual(Date.now());

    // Before its due date the subscription stays active; past it, past due; at the grace's end the period fails.
    await api.advanceSubscription(subscription.id, new Date());
    expect(await read(api, subscription.id)).toMatchObject({ status: "active", nextChargeAt: dueAt });
    await api.advanceSubscription(subscription.id, new Date(Date.parse(dueAt) + 1000));
    expect(await read(api, subscription.id)).toMatchObject({ status: "past_due", nextChargeAt: linked!.graceEndsAt });
    // No moment is said under `invoice`: its issuer reminds.
    const said = await pool.query(`SELECT 1 FROM phis.addon_event_outbox WHERE subscription_id = $1 AND payload->>'moment' IS NOT NULL`, [subscription.id]);
    expect(said.rowCount).toBe(0);
    await api.advanceSubscription(subscription.id, new Date(Date.parse(linked!.graceEndsAt) + 1000));
    expect(await read(api, subscription.id)).toMatchObject({ status: "canceled" });
    expect((await periods(api, subscription.id))[0]).toMatchObject({ status: "failed" });
  });

  it("is settled by its paid invoice, renews by opening the next period lead days before the end, and refuses a checkout", async () => {
    const api = await service();
    const { subscription } = await api.createSubscription(agreement());
    const dueAt = new Date(Date.now() + 20 * DAY).toISOString();
    const open = await invoice(subscription.id, 0, { dueAt });
    await sync(subscription.id, 0);
    const settle = (input: { periodIndex?: number; documentId?: string; at?: string; idempotencyKey?: string }) => api.settlePeriodByDocument({ subscriptionId: subscription.id,
      periodIndex: input.periodIndex ?? 0, documentId: input.documentId ?? open, at: input.at ?? new Date(Date.now() - 1000).toISOString(), idempotencyKey: input.idempotencyKey ?? "settle-0" });

    // An open invoice does not settle it; nor one of another period, or an `at` that is not its latest settlement.
    await expect(settle({})).rejects.toMatchObject({ code: "invalid_input" });
    const paidAt = new Date(Date.now() - 60_000).toISOString();
    const paid = await invoice(subscription.id, 0, { dueAt, paidAt });
    const otherPeriod = await invoice(subscription.id, 1, { dueAt, paidAt });
    await expect(settle({ documentId: otherPeriod, at: paidAt })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(settle({ documentId: paid, at: new Date().toISOString() })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(settle({ documentId: paid, periodIndex: 1, at: paidAt })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(api.settleSubscription({ subscriptionId: subscription.id, idempotencyKey: "x", methodKey: null, checkoutKind: "redirect", returnPath: "/r" }))
      .rejects.toMatchObject({ code: "invalid_state" });

    const settled = await settle({ documentId: paid, at: paidAt });
    // Paid when its invoice was settled, not when Core was told.
    expect(settled).toMatchObject({ index: 0, status: "paid", paidAt, documentId: paid, paymentIds: [] });
    const active = await read(api, subscription.id);
    expect(active).toMatchObject({ status: "active", flags: 0, period: { index: 0, startsAt: settled.startsAt, endsAt: settled.endsAt } });
    // The next period is opened lead days before this one ends.
    expect(active.nextChargeAt).toBe(new Date(Date.parse(settled.endsAt) - 30 * DAY).toISOString());
    // The same key answers the same period; another invoice or period under it is a conflict; a paid period is not settled again.
    expect(await settle({ documentId: paid, at: paidAt })).toEqual(settled);
    await expect(settle({ documentId: open, at: paidAt })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(settle({ documentId: open, at: paidAt, idempotencyKey: "settle-again" })).rejects.toMatchObject({ code: "invalid_state" });
    expect(await settle({ documentId: paid, at: paidAt, idempotencyKey: "settle-same" })).toEqual(settled);

    // The schedule waits for the request date, then opens the next period at the boundary, with nothing linked yet.
    await api.advanceSubscription(subscription.id, new Date(Date.parse(active.nextChargeAt!) - 1000));
    expect((await periods(api, subscription.id))).toHaveLength(1);
    await api.advanceSubscription(subscription.id, new Date(Date.parse(active.nextChargeAt!) + 1000));
    const renewing = await read(api, subscription.id);
    const next = (await periods(api, subscription.id))[1]!;
    expect(next).toMatchObject({ index: 1, status: "open", startsAt: settled.endsAt, amount: { minor: "12000" }, documentId: null });
    expect(next.endsAt).toBe(addPhisPaymentIntervals(new Date(settled.startsAt), YEAR, 2).toISOString());
    expect(renewing).toMatchObject({ status: "active", flags: PhisPaymentSubscriptionFlag.CustomerActionRequired, nextChargeAt: next.graceEndsAt });
  });

  it("refuses settling by document under another mode", async () => {
    const api = await service();
    // A subscription of another mode is written directly: its first payment would need a Provider checkout.
    const { subscription } = await api.createSubscription(agreement());
    const pool = await requirePhiTestDatabase();
    await pool.query(`UPDATE phis.payment_subscriptions SET record = jsonb_set(record, '{collection}', '{"mode":"payment-request","leadDays":14}'::jsonb) WHERE id = $1`, [subscription.id]);
    await expect(api.settlePeriodByDocument({ subscriptionId: subscription.id, periodIndex: 0, documentId: randomUUID(), at: new Date().toISOString(), idempotencyKey: "k" }))
      .rejects.toMatchObject({ code: "invalid_input" });
  });

  it("changes under invoice: a change now with a due is applied at once and invoiced as the new term's first period, dueDays changes with it", async () => {
    const api = await service();
    const { subscription } = await api.createSubscription(agreement());
    const paidAt = new Date(Date.now() - 60_000).toISOString();
    await api.settlePeriodByDocument({ subscriptionId: subscription.id, periodIndex: 0, at: paidAt, idempotencyKey: "first",
      documentId: await invoice(subscription.id, 0, { dueAt: new Date(Date.now() + DAY).toISOString(), paidAt }) });
    const paid = await read(api, subscription.id);

    // dueDays only under invoice, 0 to 90; the quote under `none` states no tax.
    await expect(api.previewSubscriptionChange({ subscriptionId: subscription.id, recurring: terms("24000"), dueDays: 91, timing: "period-end" })).rejects.toMatchObject({ code: "invalid_input" });
    const quote = await api.previewSubscriptionChange({ subscriptionId: subscription.id, recurring: terms("24000", "Hosting XL, one year"), timing: "now" });
    expect(quote).toMatchObject({ timing: "now", charge: { minor: "24000" }, tax: null, additions: null });
    expect(BigInt(quote.due.minor)).toBeGreaterThan(BigInt(0));

    const result = await api.changeSubscription({ subscriptionId: subscription.id, reference: "xl", idempotencyKey: randomUUID(), recurring: terms("24000", "Hosting XL, one year"),
      dueDays: 45, timing: "now", expectedDue: quote.due, checkout: null });
    expect(result.payment).toBeNull();
    expect(result.change).toMatchObject({ status: "applied", dueDays: 45, leadDays: 30, periodIndex: 1 });
    const changed = await read(api, subscription.id);
    // The paid period stays the latest paid one; the new term's first period costs the due and waits for its invoice.
    expect(changed).toMatchObject({ status: "active", period: paid.period, collection: { mode: "invoice", leadDays: 30, dueDays: 45 }, pendingChange: null,
      flags: PhisPaymentSubscriptionFlag.CustomerActionRequired, recurring: { amount: { minor: "24000" } } });
    const [first, next] = await periods(api, subscription.id);
    expect(first!.endedEarlyAt).not.toBeNull();
    expect(next).toMatchObject({ index: 1, status: "open", amount: result.change.due, changeId: result.change.id, documentId: null });
    // A change is refused while that period is open.
    await expect(api.previewSubscriptionChange({ subscriptionId: subscription.id, recurring: terms("1000"), timing: "period-end" })).rejects.toMatchObject({ code: "invalid_state" });
    // Settled by its invoice like any period: the new term runs from the change.
    const changePaidAt = new Date(Date.now() - 1000).toISOString();
    const settled = await api.settlePeriodByDocument({ subscriptionId: subscription.id, periodIndex: 1, at: changePaidAt, idempotencyKey: "xl",
      documentId: await invoice(subscription.id, 1, { dueAt: new Date(Date.now() + DAY).toISOString(), paidAt: changePaidAt }) });
    expect(await read(api, subscription.id)).toMatchObject({ period: { index: 1, startsAt: settled.startsAt, endsAt: settled.endsAt }, flags: 0 });

    // A change at the period end keeps the invoice term it names.
    const later = await api.changeSubscription({ subscriptionId: subscription.id, reference: "s", idempotencyKey: randomUUID(), recurring: terms("6000", "Hosting S, one year"),
      dueDays: 10, leadDays: 20, timing: "period-end", expectedDue: { currency: "CHF", minor: "0" }, checkout: null });
    expect(later.change).toMatchObject({ status: "scheduled", dueDays: 10, leadDays: 20 });
  });

  it("refuses dueDays outside invoice", async () => {
    const api = await service();
    const { subscription } = await api.createSubscription(agreement());
    const pool = await requirePhiTestDatabase();
    const paidAt = new Date(Date.now() - 60_000).toISOString();
    await api.settlePeriodByDocument({ subscriptionId: subscription.id, periodIndex: 0, at: paidAt, idempotencyKey: "first",
      documentId: await invoice(subscription.id, 0, { dueAt: new Date(Date.now() + DAY).toISOString(), paidAt }) });
    await pool.query(`UPDATE phis.payment_subscriptions SET record = jsonb_set(record, '{collection}', '{"mode":"payment-request","leadDays":14}'::jsonb) WHERE id = $1`, [subscription.id]);
    await expect(api.previewSubscriptionChange({ subscriptionId: subscription.id, recurring: terms("1000"), dueDays: 10, timing: "period-end" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(subject).toMatch(/^sub_/);
  });
});
