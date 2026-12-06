import { createHash, randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PhisBillingDocumentIssueInput } from "@phis/contracts/billing";

import {
  closePhiTestPool, createPhiTestSite, createPhiTestUser, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite,
} from "../../../../../../test/pg/harness";
import { StoringProvider } from "../../../../../../test/pg/payment-storing-provider";
import { billingContent, billingPayment } from "../../../../../../test/billing-fixtures";

const state = vi.hoisted(() => ({ site: null as null | { id: number; key: string; timeZone: string }, userId: 0, deny: false }));

vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteBillingApiContext: async () => state.deny
    ? { context: null, error: NextResponse.json({ error: "Site accountant or admin role required." }, { status: 403 }) }
    : { context: { site: state.site, session: { userId: state.userId }, siteRole: {}, tokenMode: null }, error: null },
}));
vi.mock("@/lib/addons/event-trigger", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));
vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));

import { allowPhisBillingSource } from "@/db/billing.mts";
import { readPhisBillingDocument } from "@/db/billing.mts";
import { ensureEntitlementSubject } from "@/db/entitlements.mts";
import { recordPhisPaymentProfileFeatures, readPhisPaymentProfile, setPhisPaymentProfileEnabled, writePhisPaymentProfile } from "@/db/payments.mts";
import { attachPhisBillingFile, createPhisBillingSeries, issuePhisBillingDocument, type PhisBillingActor } from "@/lib/billing/documents";
import { getPhisConfigSync } from "@/lib/config";
import { PhisPaymentEngine } from "@/lib/payments/engine";
import { POST as settle } from "./[id]/settlements/route";
import { POST as writeOff } from "./[id]/write-off/route";

const configured = process.env.PHIS_PG_TEST === "1";
const SELLER = "@pgtest/staff-billing-seller";
const PROVIDER = "@pgtest/staff-billing-provider";
const YEAR = { unit: "year", count: 1 } as const;

const call = (handler: typeof settle, id: string, body: unknown) =>
  handler(new NextRequest(`https://site.test/api/site/accounting/billing-documents/${id}/x`, { method: "POST", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) });

/**
 * Accounting's hand-recorded settlements and write-offs (Admin and Accountant): the guard, the shapes, a repeat
 * under the same key, and a subscription period under the collection mode `invoice` settled by the payment of
 * its invoice in the same request.
 */
describe.skipIf(!configured)("Accounting > Documents: settlements and write-offs by hand", () => {
  let site: PhiTestSite;
  let buyer: string;
  let staffSubject: string;
  const remote = new StoringProvider();
  const actor = (): PhisBillingActor => ({ siteId: site.id, addonId: SELLER, actorUserId: null, billingStaff: async () => false, listeners: () => [] });
  const rules = { declaredKinds: ["invoice", "credit-note", "reminder"] as const, mayIssueFor: () => false, payRoutes: [] };
  const issue = (overrides: Partial<PhisBillingDocumentIssueInput> = {}) => issuePhisBillingDocument(actor(), {
    kind: "invoice", series: "invoice", idempotencyKey: randomUUID(), label: "Hosting", subject: buyer, reference: "HOST-1",
    issuer: { kind: "merchant", name: "Phisys AG", taxId: null }, file: "follows",
    content: billingContent({ lines: [{ description: "Hosting", quantity: "1", unit: null, unitMinor: "15000", lineMinor: "15000", taxRate: null, taxCategory: "service",
      servicePeriod: null }], totals: { net: { currency: "CHF", minor: "15000" }, taxes: [], total: { currency: "CHF", minor: "15000" } },
    payment: billingPayment() }) as PhisBillingDocumentIssueInput["content"], ...overrides,
  }, { ...rules, declaredKinds: [...rules.declaredKinds] });
  const bytes = new TextEncoder().encode("%PDF-1.7 staff");
  const attach = (documentId: string) => attachPhisBillingFile(actor(), { documentId, contentType: "application/pdf", byteSize: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"), body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }) });

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("staff-billing");
    await pool.query("UPDATE phis.sites SET time_zone = 'Europe/Zurich' WHERE id = $1", [site.id]);
    state.site = { id: site.id, key: site.key, timeZone: "Europe/Zurich" };
    for (const addon of [SELLER, PROVIDER]) {
      await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
        VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);
    }
    await allowPhisBillingSource(pool, site.id, SELLER, ["invoice", "credit-note", "reminder"]);
    await createPhisBillingSeries(site.id, { key: "invoice", label: "Invoices", template: "S-{xxxx}", reset: "none", kinds: ["invoice", "credit-note", "reminder"],
      sources: [SELLER] }, [SELLER]);
    buyer = await ensureEntitlementSubject(pool, site.id, await createPhiTestUser(site));
    state.userId = await createPhiTestUser(site);
    staffSubject = await ensureEntitlementSubject(pool, site.id, state.userId);
    const policy = { roles: [], jobs: [], events: [] };
    const profile = await writePhisPaymentProfile(pool, site.id, PROVIDER, {
      key: "sandbox", providerKey: `${PROVIDER}/test`, mode: "test", credentialReferences: {}, observers: [], grants: [
        { consumerAddonId: SELLER, operations: ["read", "create", "subscription-read", "subscription-create", "subscription-cancel", "subscription-change"],
          merchantActions: { capture: policy, cancel: policy, refund: policy, subscriptionEnd: policy, subscriptionPrice: policy } },
      ],
    }, false);
    await recordPhisPaymentProfileFeatures(pool, profile, "acct_stored", "test", "CHF", []);
    await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "sandbox"))!, true);
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    for (const table of ["addon_event_outbox", "entitlements", "billing_documents", "payment_subscription_changes"]) {
      await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
    }
    await pool.query("DELETE FROM phis.payment_subscription_periods WHERE subscription_id IN (SELECT id FROM phis.payment_subscriptions WHERE site_id = $1)", [site.id]);
    await pool.query("DELETE FROM phis.payment_subscriptions WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.payment_profiles WHERE site_id = $1", [site.id]);
    const root = getPhisConfigSync().media?.local?.rootDir?.trim();
    if (root && path.isAbsolute(root)) {
      const dir = path.join(root, "core", "billing-documents");
      for (const entry of await readdir(dir).catch(() => [] as string[])) if (entry === site.key) await rm(path.join(dir, entry), { recursive: true, force: true });
    }
    await dropPhiTestSites();
    for (const addon of [SELLER, PROVIDER]) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await closePhiTestPool();
  });

  it("is refused to anybody the guard refuses, and answers refusals as { error, code }", async () => {
    const invoice = await issue();
    state.deny = true;
    try {
      expect((await call(settle, invoice.id, {})).status).toBe(403);
      expect((await call(writeOff, invoice.id, {})).status).toBe(403);
    } finally { state.deny = false; }
    const refused = async (handler: typeof settle, id: string, body: unknown) => { const response = await call(handler, id, body); return [response.status, (await response.json()).code]; };
    const ok = { at: "2026-06-10", minor: "100", method: "transfer", idempotencyKey: randomUUID() };
    expect(await refused(settle, invoice.id, { ...ok, method: "payment" })).toEqual([400, "invalid_input"]);
    expect(await refused(settle, invoice.id, { ...ok, at: "2026-02-30" })).toEqual([400, "invalid_input"]);
    expect(await refused(settle, invoice.id, { ...ok, at: "2999-01-01" })).toEqual([400, "invalid_input"]);
    expect(await refused(settle, invoice.id, { ...ok, minor: "15001" })).toEqual([400, "invalid_input"]);
    expect(await refused(settle, invoice.id, { ...ok, reference: "x".repeat(256) })).toEqual([400, "invalid_input"]);
    expect(await refused(settle, randomUUID(), ok)).toEqual([404, "not_found"]);
    expect(await refused(writeOff, invoice.id, { reason: "", idempotencyKey: randomUUID() })).toEqual([400, "invalid_input"]);
    expect(await refused(writeOff, invoice.id, { reason: "x".repeat(501), idempotencyKey: randomUUID() })).toEqual([400, "invalid_input"]);
  });

  it("records a settlement by the acting person, a day in the Site's time zone, and answers a repeat as it stands", async () => {
    const invoice = await issue();
    const body = { at: "2026-06-10", minor: "5000", method: "transfer", reference: "camt.054 4711", idempotencyKey: randomUUID() };
    const first = await call(settle, invoice.id, body);
    expect(first.status).toBe(200);
    const answer = await first.json();
    expect(answer).toMatchObject({ period: null, periodRefusal: null, document: { id: invoice.id, paymentState: { state: "partially-paid", paidMinor: "5000" } } });
    // Midnight in Zurich (summer time) is 22:00 the day before in UTC.
    expect(answer.document.settlements).toEqual([{ at: "2026-06-09T22:00:00.000Z", minor: "5000", method: "transfer", paymentId: null, reference: "camt.054 4711",
      recordedBy: staffSubject, recordedAt: expect.any(String) }]);
    const again = await (await call(settle, invoice.id, body)).json();
    expect(again.document.version).toBe(answer.document.version);
    expect((await call(settle, invoice.id, { ...body, minor: "4000" })).status).toBe(409);
    const instant = await (await call(settle, invoice.id, { ...body, at: "2026-06-11T08:30:00+02:00", minor: "10000", reference: null, idempotencyKey: randomUUID() })).json();
    expect(instant.document.paymentState).toMatchObject({ state: "paid", paidMinor: "15000", at: "2026-06-11T06:30:00.000Z" });
  });

  it("writes off what is open, once, and answers a repeat under the same key", async () => {
    const invoice = await issue();
    const key = randomUUID();
    const first = await (await call(writeOff, invoice.id, { reason: "Insolvent", idempotencyKey: key })).json();
    expect(first.document).toMatchObject({ paymentState: { state: "written-off" }, writtenOff: { reason: "Insolvent", recordedBy: staffSubject } });
    expect((await (await call(writeOff, invoice.id, { reason: "Insolvent", idempotencyKey: key })).json()).document.version).toBe(first.document.version);
    const other = await call(writeOff, invoice.id, { reason: "Again", idempotencyKey: randomUUID() });
    expect([other.status, (await other.json()).code]).toEqual([409, "invalid_state"]);
    expect((await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, invoice.id))!.writtenOffKey).toBe(key);
  });

  it("settles a subscription period under `invoice` when the settlement pays its invoice, in the same request", async () => {
    const pool = await requirePhiTestDatabase();
    const engine = new PhisPaymentEngine({ pool, scope: { siteId: site.id, siteKey: site.key, consumerAddonId: SELLER }, signal: new AbortController().signal,
      publicBaseUrl: async () => `https://${site.key}.invalid`, resolveProvider: async () => remote, merchantAuthorized: async () => true });
    const terms = (minor: string) => ({ amount: { currency: "CHF", minor }, pricing: { basis: "final" as const, tax: "none" as const }, description: "Hosting, one year" });
    const { subscription } = await engine.createSubscription({ profileKey: "sandbox", reference: `sub-${randomUUID()}`, idempotencyKey: randomUUID(),
      payerReference: `payer-${randomUUID()}`, interval: YEAR, recurring: terms("15000"), first: terms("15000"), collection: { mode: "invoice", leadDays: 30, dueDays: 20 },
      graceDays: 14, methodKey: null, checkoutKind: "redirect", returnPath: "/never" });
    const invoice = await issue({ reference: subscription.reference, subscription: { subscriptionId: subscription.id, periodIndex: 0 } });
    await attach(invoice.id);
    expect((await engine.listSubscriptionPeriods(subscription.id))[0]).toMatchObject({ index: 0, status: "open", documentId: invoice.id });

    const part = await (await call(settle, invoice.id, { at: "2026-06-10", minor: "5000", method: "transfer", idempotencyKey: randomUUID() })).json();
    expect(part).toMatchObject({ period: null, periodRefusal: null });
    const paidKey = randomUUID();
    const paid = await (await call(settle, invoice.id, { at: "2026-06-12", minor: "10000", method: "cash", idempotencyKey: paidKey })).json();
    expect(paid.document.paymentState).toMatchObject({ state: "paid", paidMinor: "15000" });
    expect(paid).toMatchObject({ periodRefusal: null, period: { index: 0, status: "paid", documentId: invoice.id } });
    expect((await engine.getSubscription(subscription.id))).toMatchObject({ status: "active", period: { index: 0 } });
    // The repeat answers the settled period as it is.
    expect(await (await call(settle, invoice.id, { at: "2026-06-12", minor: "10000", method: "cash", idempotencyKey: paidKey })).json())
      .toMatchObject({ period: { index: 0, status: "paid", documentId: invoice.id }, periodRefusal: null });
  });
});
