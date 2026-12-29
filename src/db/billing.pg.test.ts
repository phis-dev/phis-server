import { randomUUID, createHash } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PhisBillingDocumentFlag, PhisBillingNumberSeriesFlag, type PhisBillingDocumentIssueInput, type PhisBillingDocumentKind } from "@phis/contracts/billing";
import { PhisPaymentDocumentFeatureFlag, type PhisPaymentProviderDocument, type PhisPaymentProviderV1 } from "@phis/contracts/payments";

import {
  attachPhisBillingFile, closePhisBillingSeriesById, createPhisBillingSeries, editPhisBillingSeries,
  failPhisProviderDocuments, getPhisBillingDocumentFor, issuePhisBillingDocument, listPhisBillingDocumentsFor, listPhisBillingSeriesRecords,
  openPhisBillingDocument, phisProviderDocumentCollector, preparePhisBillingPreview, previewPhisBillingSeries, readPhisBillingDocumentFile, recordPhisBillingSettlement,
  removeExpiredPhisBillingDocuments, retryPhisProviderDocument, verifyPhisBillingOpen, voidIncompletePhisBillingDocuments, voidPhisBillingDocument,
  writeOffPhisBillingDocument, type PhisBillingActor,
} from "@/lib/billing/documents";
import { phisBillingListRows } from "@/lib/billing/routes";
import { readPhisBillingFile } from "@/lib/billing/store";
import { PhisBillingError } from "@/lib/billing/validation";
import { getPhisConfigSync } from "@/lib/config";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";
import {
  allowPhisBillingSource, readPhisBillingDocument, setPhisBillingRetentionYears, takePhisBillingSerial,
} from "./billing.mts";
import { listPendingPhisAddonEvents } from "./addon-events";
import { ensureEntitlementSubject } from "./entitlements.mts";
import { readPhisPayment, readPhisPaymentProfile } from "./payments.mts";
import { syncPhisPaymentSubscriptionPeriodDocument } from "./payment-subscriptions.mts";
import { deletePhisAccount } from "./account-deletion.mts";
import { readPhisCustomerNumber } from "./customer-numbers.mts";
import { updateSiteTimeZone } from "./sites";
import { closePhiTestPool, createPhiTestSite, createPhiTestUser, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";
import { billingContent, billingPayment } from "../../test/billing-fixtures";

vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));
// The seam to payments:v1 runs as it is; the spy only records that billing called it, and for which period.
vi.mock("@/db/payment-subscriptions.mts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./payment-subscriptions.mts")>();
  return { ...original, syncPhisPaymentSubscriptionPeriodDocument: vi.fn(original.syncPhisPaymentSubscriptionPeriodDocument) };
});

const ISSUER = "@pgtest/billing-issuer";
const SELLER = "@pgtest/billing-seller";
const OTHER = "@pgtest/billing-other";
const PROVIDER = "@pgtest/billing-provider";
const ALL_KINDS: PhisBillingDocumentKind[] = ["invoice", "credit-note", "reminder", "receipt", "confirmation"];
const listeners = () => [ISSUER, SELLER];
const rules = { declaredKinds: ALL_KINDS, mayIssueFor: (id: string) => id === SELLER, payRoutes: ["pay-invoice"] };

const chf = (minor: string, overrides: Record<string, unknown> = {}) => billingContent({
  lines: [{ description: "Line", quantity: "1", unit: null, unitMinor: minor, lineMinor: minor, taxRate: null, taxCategory: "general", servicePeriod: null }],
  totals: { net: { currency: "CHF", minor }, taxes: [], total: { currency: "CHF", minor } }, ...overrides,
});
/** A reminder's content: its level, what is open of the invoice, a new due date, and a fee of its own (`fee` "0": none). */
const reminderContent = (openMinor: string, fee = "0", level = 1) => billingContent({
  lines: fee === "0" ? [] : [{ reference: "fee", kind: "fee", description: "Reminder fee", quantity: "1", unit: null, unitMinor: fee, lineMinor: fee, taxRate: null,
    taxCategory: "general", taxability: "outside-scope", servicePeriod: null }],
  totals: { net: { currency: "CHF", minor: fee }, taxes: [], total: { currency: "CHF", minor: fee } },
  payment: billingPayment({ dueAt: "2026-07-15T00:00:00.000Z" }), reminder: { level, openMinor },
}) as PhisBillingDocumentIssueInput["content"];

describe("billing:v1 documents and number series", () => {
  let site: PhiTestSite;
  let owner: number; let stranger: number; let leaving: number;
  let ownerSubject: string; let leavingSubject: string;

  const issuerActor = (): PhisBillingActor => ({ siteId: site.id, addonId: ISSUER, actorUserId: null, billingStaff: async () => false, listeners });
  const addonActor = (addonId: string, actorUserId: number | null = null, staff = false): PhisBillingActor =>
    ({ siteId: site.id, addonId, actorUserId, billingStaff: async () => staff, listeners });
  const personActor = (actorUserId: number, staff = false): PhisBillingActor =>
    ({ siteId: site.id, addonId: null, actorUserId, billingStaff: async () => staff, listeners });
  const issueInput = (overrides: Partial<PhisBillingDocumentIssueInput> = {}): PhisBillingDocumentIssueInput => ({
    kind: "invoice", series: "invoice", idempotencyKey: randomUUID(), label: "PhiVoice AI Pro, yearly", subject: ownerSubject, reference: "S100",
    // Without tax: a document that prints tax names a recorded tax transaction (payments-stated.pg.test.ts issues those).
    issuedAt: "2026-06-01T10:00:00Z", issuer: { kind: "merchant", name: "Phisys AG", taxId: "CHE-123.456.789 MWST" }, content: chf("3600") as PhisBillingDocumentIssueInput["content"],
    file: "follows", consumerAddonId: SELLER, ...overrides,
  });
  const issue = (overrides: Partial<PhisBillingDocumentIssueInput> = {}) => issuePhisBillingDocument(issuerActor(), issueInput(overrides), rules);
  const refusal = async (work: Promise<unknown>) => { try { await work; } catch (error) { return error instanceof PhisBillingError ? error.code : String(error); } return "accepted"; };

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("billing");
    // `open` addresses the Site's public origin, which only a Site that is served has.
    await pool.query("UPDATE phis.sites SET flags = flags | $2 WHERE id = $1", [site.id, SITE_FLAG_ACTIVE]);
    for (const addon of [ISSUER, SELLER, OTHER, PROVIDER]) {
      await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
        VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);
      await pool.query(`INSERT INTO phis.site_server_addons (site_id, addon_id, flags, configuration_status) VALUES ($1, $2, 1, 'ready')`, [site.id, addon]);
    }
    await allowPhisBillingSource(pool, site.id, ISSUER, ALL_KINDS);
    owner = await createPhiTestUser(site); stranger = await createPhiTestUser(site); leaving = await createPhiTestUser(site);
    ownerSubject = await ensureEntitlementSubject(pool, site.id, owner);
    await ensureEntitlementSubject(pool, site.id, stranger);
    leavingSubject = await ensureEntitlementSubject(pool, site.id, leaving);
    await createPhisBillingSeries(site.id, { key: "invoice", label: "Invoices", template: "INV-{YYYY}-{xxxx}", reset: "yearly",
      kinds: ["invoice", "credit-note", "reminder"], sources: [ISSUER] }, [ISSUER]);
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    // Fixture-only teardown; a document is otherwise removed by its retention only.
    await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1 AND corrects_id IS NOT NULL", [site.id]);
    await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.payment_subscriptions WHERE site_id = $1", [site.id]);
    for (const table of ["addon_event_outbox", "payment_record_tasks"]) await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
    await pool.query("DELETE FROM phis.payment_refunds WHERE payment_id IN (SELECT id FROM phis.payments WHERE site_id = $1)", [site.id]);
    await pool.query("DELETE FROM phis.payments WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.payment_profiles WHERE site_id = $1", [site.id]);
    const root = getPhisConfigSync().media?.local?.rootDir?.trim();
    if (root && path.isAbsolute(root)) {
      const dir = path.join(root, "billing");
      for (const entry of await readdir(dir).catch(() => [] as string[])) if (entry.startsWith("pgtest-")) await rm(path.join(dir, entry), { recursive: true, force: true });
    }
    await dropPhiTestSites();
    for (const addon of [ISSUER, SELLER, OTHER, PROVIDER]) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await closePhiTestPool();
  });

  describe("number series", () => {
    it("previews, refuses a second open series of a key, replaces one, and closes", async () => {
      expect(await previewPhisBillingSeries(site.id, { template: "PHI-{YY}{xxxxx}", reset: "yearly" })).toEqual({ next: `PHI-${String(new Date().getUTCFullYear() % 100)}00001` });
      expect(await refusal(previewPhisBillingSeries(site.id, { template: "PHI {x}", reset: "none" }))).toBe("invalid_input");
      const first = await createPhisBillingSeries(site.id, { key: "reminder", label: "Reminders", template: "M-{xxx}", reset: "none", kinds: ["reminder"], sources: [ISSUER] }, [ISSUER]);
      expect(first.next).toBe("M-001");
      expect(await refusal(createPhisBillingSeries(site.id, { key: "reminder", label: "Again", template: "N-{x}", reset: "none", kinds: ["reminder"] }, [ISSUER]))).toBe("invalid_state");
      expect(await refusal(createPhisBillingSeries(site.id, { key: "other", label: "X", template: "O-{x}", reset: "none", kinds: ["invoice"], sources: [OTHER] }, [ISSUER]))).toBe("invalid_input");
      const second = await createPhisBillingSeries(site.id, { key: "reminder", label: "Reminders 2", template: "MR-{xxxx}", reset: "none", kinds: ["reminder"], replaces: first.id }, [ISSUER]);
      const all = await listPhisBillingSeriesRecords(site.id);
      expect(all.find(entry => entry.id === first.id)!.flags & PhisBillingNumberSeriesFlag.Closed).toBeTruthy();
      expect(all.find(entry => entry.id === second.id)!.closedAt).toBeNull();
      const closed = await closePhisBillingSeriesById(site.id, second.id);
      expect(closed!.flags & PhisBillingNumberSeriesFlag.Closed).toBeTruthy();
      expect(await refusal(editPhisBillingSeries(site.id, second.id, { label: "Changed" }, [ISSUER]))).toBe("invalid_state");
    });

    it("goes on behind the highest number a template gave before, whatever stood in between", async () => {
      const add = (template: string, reset: "none" | "yearly", replaces?: string) => createPhisBillingSeries(site.id,
        { key: "back", label: "Back", template, reset, kinds: ["invoice"], sources: [ISSUER], replaces }, [ISSUER]);
      const first = await add("BK-{YYYY}-{xxx}", "yearly");
      for (const at of ["2025-03-01", "2026-03-01", "2026-04-01"]) await issue({ series: "back", issuedAt: `${at}T10:00:00Z` });
      const other = await add("OTHER-{xxx}", "none", first.id);
      expect(other.next).toBe("OTHER-001");
      await issue({ series: "back" });
      const back = await add("BK-{YYYY}-{xxx}", "yearly", other.id);
      // Each year on its own, a year never numbered in from 1.
      expect((await issue({ series: "back", issuedAt: "2026-05-01T10:00:00Z" })).number).toBe("BK-2026-003");
      expect((await issue({ series: "back", issuedAt: "2025-05-01T10:00:00Z" })).number).toBe("BK-2025-002");
      expect((await issue({ series: "back", issuedAt: "2027-05-01T10:00:00Z" })).number).toBe("BK-2027-001");
      // Without a reset all its years are one, so it goes on behind every one of them; the preview says the same.
      expect(await previewPhisBillingSeries(site.id, { template: "BK-{YYYY}-{xxx}", reset: "none" })).toEqual({ next: `BK-${new Date().getUTCFullYear()}-004` });
      const endless = await add("BK-{YYYY}-{xxx}", "none", back.id);
      expect(endless.next).toBe(`BK-${new Date().getUTCFullYear()}-004`);
      expect((await issue({ series: "back", issuedAt: "2026-06-01T10:00:00Z" })).number).toBe("BK-2026-004");
      // And back to a yearly one: behind the endless one only in the years it numbered in.
      const yearly = await add("BK-{YYYY}-{xxx}", "yearly", endless.id);
      expect((await issue({ series: "back", issuedAt: "2026-07-01T10:00:00Z" })).number).toBe("BK-2026-005");
      expect((await issue({ series: "back", issuedAt: "2025-07-01T10:00:00Z" })).number).toBe("BK-2025-003");
      await closePhisBillingSeriesById(site.id, yearly.id);
      const pool = await requirePhiTestDatabase();
      const { rows } = await pool.query("SELECT number FROM phis.billing_documents WHERE site_id = $1 AND number LIKE 'BK-%' GROUP BY number HAVING COUNT(*) > 1", [site.id]);
      expect(rows).toEqual([]);
    });

    it("lets a used series only gain kinds", async () => {
      const series = await createPhisBillingSeries(site.id, { key: "growing", label: "Growing", template: "G-{x}", reset: "none", kinds: ["invoice"], sources: [ISSUER] }, [ISSUER]);
      expect((await editPhisBillingSeries(site.id, series.id, { kinds: ["reminder"] }, [ISSUER]))!.kinds).toEqual(["reminder"]);
      await editPhisBillingSeries(site.id, series.id, { kinds: ["invoice"] }, [ISSUER]);
      await issue({ series: "growing" });
      const used = (await listPhisBillingSeriesRecords(site.id)).find(entry => entry.id === series.id)!;
      expect(used.flags & PhisBillingNumberSeriesFlag.Used).toBeTruthy();
      expect(used.next).toBe("G-2");
      expect(await refusal(editPhisBillingSeries(site.id, series.id, { kinds: ["reminder"] }, [ISSUER]))).toBe("invalid_state");
      expect((await editPhisBillingSeries(site.id, series.id, { kinds: ["invoice", "credit-note"], label: "Growing more" }, [ISSUER]))!.kinds).toEqual(["invoice", "credit-note"]);
    });
  });

  describe("issuing", () => {
    it("numbers concurrent issues without a gap, and a rolled-back serial leaves none", async () => {
      const series = await createPhisBillingSeries(site.id, { key: "burst", label: "Burst", template: "B-{xxx}", reset: "none", kinds: ["invoice"], sources: [ISSUER] }, [ISSUER]);
      const documents = await Promise.all(Array.from({ length: 20 }, () => issue({ series: "burst" })));
      expect(documents.map(document => document.number).sort()).toEqual(Array.from({ length: 20 }, (_, index) => `B-${String(index + 1).padStart(3, "0")}`));
      const pool = await requirePhiTestDatabase();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        expect(await takePhisBillingSerial(client, series.id, 0)).toBe(BigInt(21));
        await client.query("ROLLBACK");
      } finally { client.release(); }
      expect((await issue({ series: "burst" })).number).toBe("B-021");
    });

    it("counts a yearly series per issue year", async () => {
      expect((await issue({ issuedAt: "2027-01-15T10:00:00Z" })).number).toBe("INV-2027-0001");
      expect((await issue({ issuedAt: "2027-02-15T10:00:00Z" })).number).toBe("INV-2027-0002");
      const thisYear = await issue({ issuedAt: "2025-03-01T10:00:00Z" });
      expect(thisYear.number).toBe("INV-2025-0001");
      expect(thisYear.retainUntil).toBe("2036-01-01T00:00:00.000Z");
    });

    it("is idempotent on its key and refuses other content under it", async () => {
      const input = issueInput();
      const first = await issuePhisBillingDocument(issuerActor(), input, rules);
      const again = await issuePhisBillingDocument(issuerActor(), structuredClone(input), rules);
      expect(again.id).toBe(first.id);
      expect(again.number).toBe(first.number);
      expect(await refusal(issuePhisBillingDocument(issuerActor(), { ...input, label: "Other" }, rules))).toBe("idempotency_conflict");
    });

    it("refuses a source the operator did not allow, a kind the manifest does not declare, and a sale not naming it", async () => {
      expect(await refusal(issuePhisBillingDocument(addonActor(OTHER), issueInput(), rules))).toBe("forbidden");
      expect(await refusal(issuePhisBillingDocument(issuerActor(), issueInput(), { ...rules, declaredKinds: ["receipt"] }))).toBe("forbidden");
      expect(await refusal(issue({ consumerAddonId: OTHER }))).toBe("forbidden");
      expect(await refusal(issue({ series: "nope" }))).toBe("forbidden");
      expect(await refusal(issue({ kind: "receipt", series: "invoice", file: "none" }))).toBe("invalid_input");
      expect(await refusal(issue({ file: "none" }))).toBe("invalid_input");
      expect(await refusal(issue({ subject: "sub_aaaaaaaaaaaaaaaaaaaaaaaa" }))).toBe("invalid_input");
      expect(await refusal(issue({ payment: { paymentId: randomUUID(), refundId: null } }))).toBe("invalid_input");
    });

    it("prints no tax the ledger does not hold: a non-zero tax names its transaction, which has to be a recorded one", async () => {
      expect(await refusal(issue({ content: billingContent() as PhisBillingDocumentIssueInput["content"] }))).toBe("invalid_input");
      expect(await refusal(issue({ taxTransactionId: randomUUID() }))).toBe("invalid_input");
      // A zero line per jurisdiction and rate is printed without a transaction.
      const zero = billingContent({ totals: { net: { currency: "CHF", minor: "3600" },
        taxes: [{ rate: "0", jurisdiction: "LI", base: { currency: "CHF", minor: "3600" }, tax: { currency: "CHF", minor: "0" } }], total: { currency: "CHF", minor: "3600" } } });
      const issued = await issue({ content: zero as PhisBillingDocumentIssueInput["content"] });
      expect(issued.taxTransactionId).toBeNull();
      expect(issued.content!.totals.taxes[0]!.jurisdiction).toBe("LI");
    });

    it("issues a receipt or confirmation without a file as available, numbered by the issuer", async () => {
      const receipt = await issue({ kind: "receipt", series: undefined, number: "R-1", file: "none" });
      expect(receipt).toMatchObject({ status: "available", number: "R-1", file: null, paymentState: null });
      const confirmation = await issue({ kind: "confirmation", series: undefined, file: "none" });
      expect(confirmation).toMatchObject({ status: "available", number: null });
      expect(await refusal(issue({ kind: "receipt", series: undefined, number: "R-1", file: "none" }))).toBe("invalid_input");
    });

    it("credits an invoice up to its total, then refuses, and marks it Credited", async () => {
      const invoice = await issue();
      const credit = (minor: string) => issue({ kind: "credit-note", correctsId: invoice.id, content: chf(minor) as PhisBillingDocumentIssueInput["content"] });
      expect((await credit("2000")).number).toMatch(/^INV-2026-/u);
      expect((await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, invoice.id))!.record.flags & PhisBillingDocumentFlag.Credited).toBe(0);
      await credit("1600");
      expect((await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, invoice.id))!.record.flags & PhisBillingDocumentFlag.Credited).toBeTruthy();
      expect(await refusal(credit("1"))).toBe("invalid_input");
      expect(await refusal(issue({ kind: "reminder", content: reminderContent("1") }))).toBe("invalid_input");
      expect(await refusal(issue({ kind: "invoice", correctsId: invoice.id }))).toBe("invalid_input");
      const credited = (await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, invoice.id))!.record;
      expect(credited.creditedMinor).toBe("3600");
      // Nothing is owed any more: nothing is open, and nothing is reminded of.
      expect(credited.paymentState).toMatchObject({ state: "paid", paidMinor: "0" });
      expect(await refusal(issue({ kind: "reminder", correctsId: invoice.id, content: reminderContent("1") }))).toBe("invalid_input");
    });

    it("takes back what a voided credit note took off its invoice, and Credited with it", async () => {
      const invoice = await issue();
      const note = await issue({ kind: "credit-note", correctsId: invoice.id, content: chf("3600") as PhisBillingDocumentIssueInput["content"] });
      const pool = await requirePhiTestDatabase();
      expect((await readPhisBillingDocument(pool, site.id, invoice.id))!.record.flags & PhisBillingDocumentFlag.Credited).toBeTruthy();
      await voidPhisBillingDocument(issuerActor(), { documentId: note.id, reason: "wrong amount" });
      const after = (await readPhisBillingDocument(pool, site.id, invoice.id))!.record;
      expect(after.flags & PhisBillingDocumentFlag.Credited).toBe(0);
      expect(after).toMatchObject({ creditedMinor: "0", paymentState: { state: "open" } });
      expect(after.version).toBeGreaterThan(invoice.version + 1);
    });

    it("issues a reminder as its own document: of an open invoice, up to what is owed, with a payment state only for a fee", async () => {
      const invoice = await issue({ content: chf("3600", { payment: billingPayment() }) as PhisBillingDocumentIssueInput["content"] });
      const plain = await issue({ kind: "reminder", correctsId: invoice.id, content: reminderContent("3600") });
      expect(plain).toMatchObject({ correctsId: invoice.id, paymentState: null, dueAt: "2026-07-15T00:00:00.000Z", content: { reminder: { level: 1, openMinor: "3600" } } });
      const withFee = await issue({ kind: "reminder", correctsId: invoice.id, content: reminderContent("3600", "2000", 2) });
      expect(withFee).toMatchObject({ paymentState: { state: "open", paidMinor: "0" }, total: { minor: "2000" } });
      expect(await refusal(issue({ kind: "reminder", correctsId: invoice.id, content: reminderContent("3601") }))).toBe("invalid_input");
      // A reminder prints the tax of its own lines, never its invoice's: it names no transaction of the invoice.
      expect(await refusal(issue({ kind: "reminder", correctsId: invoice.id, content: { ...reminderContent("3600"), reminder: null } as PhisBillingDocumentIssueInput["content"] }))).toBe("invalid_input");
      expect((await listPhisBillingDocumentsFor(issuerActor(), { correctsId: invoice.id })).documents.map(document => document.id).sort()).toEqual([plain.id, withFee.id].sort());
      await writeOffPhisBillingDocument(issuerActor(), { documentId: invoice.id, reason: "Gone", at: "2026-09-01T00:00:00Z" });
      expect(await refusal(issue({ kind: "reminder", correctsId: invoice.id, content: reminderContent("3600", "0", 3) }))).toBe("invalid_state");
    });

    it("sets the buyer's customer number itself: an invoice's from its subject's stored number, given at issue where it had none; a credit note's and a reminder's the invoice's", async () => {
      const pool = await requirePhiTestDatabase();
      const content = (minor: string) => chf(minor, { payment: billingPayment() }) as PhisBillingDocumentIssueInput["content"];
      const strangerSubject = await ensureEntitlementSubject(pool, site.id, stranger);
      // No customer number series on the Site: none is given, and its credit notes carry none either.
      const unnumbered = await issue({ content: content("3600") });
      expect(unnumbered.customerNumber).toBeNull();
      expect(await readPhisCustomerNumber(pool, site.id, owner)).toBeNull();
      expect((await issue({ kind: "credit-note", correctsId: unnumbered.id, content: chf("100") as PhisBillingDocumentIssueInput["content"] })).customerNumber).toBeNull();

      // The customer number series numbers people: no kinds, no Add-ons, nothing issued from it.
      expect(await refusal(createPhisBillingSeries(site.id, { key: "customer", label: "Customers", template: "PGB-{xxxxx}", reset: "none", kinds: ["invoice"] }, [ISSUER]))).toBe("invalid_input");
      expect(await refusal(createPhisBillingSeries(site.id, { key: "customer", label: "Customers", template: "PGB-{xxxxx}", reset: "none", sources: [ISSUER] }, [ISSUER]))).toBe("invalid_input");
      expect(await refusal(createPhisBillingSeries(site.id, { key: "plain", label: "Plain", template: "PL-{x}", reset: "none" }, [ISSUER]))).toBe("invalid_input");
      const customers = await createPhisBillingSeries(site.id, { key: "customer", label: "Customer numbers", template: "PGB-{xxxxx}", reset: "none" }, [ISSUER]);
      expect(customers).toMatchObject({ key: "customer", kinds: [], sources: [], next: "PGB-00001" });
      expect(await refusal(editPhisBillingSeries(site.id, customers.id, { kinds: ["invoice"] }, [ISSUER]))).toBe("invalid_input");
      expect((await editPhisBillingSeries(site.id, customers.id, { label: "Customers" }, [ISSUER]))!).toMatchObject({ label: "Customers", kinds: [] });
      expect(await refusal(issue({ series: "customer", content: content("100") }))).toBe("forbidden");
      try {
        // The preview carries what issue would set, and keeps nothing.
        const { idempotencyKey: _key, file: _file, ...preview } = issueInput({ content: content("3600") });
        expect((await preparePhisBillingPreview(issuerActor(), preview, rules)).record.customerNumber).toBe("PGB-00001");
        expect(await readPhisCustomerNumber(pool, site.id, owner)).toBeNull();

        // The first invoice gives the subject their number in its transaction; every later one reads it.
        const invoice = await issue({ content: content("3600") });
        expect(invoice.customerNumber).toBe("PGB-00001");
        expect(await readPhisCustomerNumber(pool, site.id, owner)).toBe("PGB-00001");
        expect((await readPhisBillingDocument(pool, site.id, invoice.id))!.record.customerNumber).toBe("PGB-00001");
        expect((await issue({ content: content("200") })).customerNumber).toBe("PGB-00001");
        // A guest's purchase, a receipt and a confirmation carry none.
        expect((await issue({ subject: null, content: content("100") })).customerNumber).toBeNull();
        expect((await issue({ kind: "receipt", series: undefined, number: `R-${randomUUID()}`, file: "none" })).customerNumber).toBeNull();
        expect((await issue({ kind: "confirmation", series: undefined, file: "none" })).customerNumber).toBeNull();

        // A new template is a new series: the numbers given stay, the next person is numbered by it.
        const replaced = await createPhisBillingSeries(site.id, { key: "customer", label: "Customer numbers", template: "NEW-{xxxx}", reset: "none", replaces: customers.id }, [ISSUER]);
        expect((await issue({ kind: "credit-note", correctsId: invoice.id, content: chf("100") as PhisBillingDocumentIssueInput["content"] })).customerNumber).toBe("PGB-00001");
        expect((await issue({ kind: "reminder", correctsId: invoice.id, content: reminderContent("3500") })).customerNumber).toBe("PGB-00001");
        expect((await issue({ content: content("100") })).customerNumber).toBe("PGB-00001");
        expect((await issue({ subject: strangerSubject, content: content("100") })).customerNumber).toBe("NEW-0001");
        expect(await readPhisCustomerNumber(pool, site.id, stranger)).toBe("NEW-0001");

        // An issuer names none, neither to issue nor to preview.
        expect(await refusal(issue({ customerNumber: "PGB-0000001" } as Partial<PhisBillingDocumentIssueInput>))).toBe("invalid_input");
        expect(await refusal(preparePhisBillingPreview(issuerActor(), { ...preview, customerNumber: null } as typeof preview, rules))).toBe("invalid_input");
        await closePhisBillingSeriesById(site.id, replaced.id);
      } finally {
        await pool.query("UPDATE phis.billing_number_series SET flags = flags | 1, closed_at = NOW() WHERE site_id = $1 AND key = 'customer' AND (flags & 1) = 0", [site.id]);
      }
    });

    it("refuses an invoice without a buyer, and a payRoute that is not one of the issuer's", async () => {
      expect(await refusal(issue({ content: chf("100", { buyer: null }) as PhisBillingDocumentIssueInput["content"] }))).toBe("invalid_input");
      expect(await refusal(issue({ content: chf("100", { payment: billingPayment({ payRoute: "other-route" }) }) as PhisBillingDocumentIssueInput["content"] }))).toBe("invalid_input");
      const payable = await issue({ content: chf("100", { payment: billingPayment({ payRoute: "pay-invoice" }) }) as PhisBillingDocumentIssueInput["content"] });
      expect(payable.content!.payment!.payRoute).toBe("pay-invoice");
    });

    it("records who issued it by hand, only ever the acting person", async () => {
      const staff = addonActor(ISSUER, owner);
      const byHand = await issuePhisBillingDocument(staff, issueInput({ issuedBy: ownerSubject }), rules);
      expect(byHand.issuedBy).toBe(ownerSubject);
      expect((await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, byHand.id))!.record.issuedBy).toBe(ownerSubject);
      expect(await refusal(issuePhisBillingDocument(addonActor(ISSUER, stranger), issueInput({ issuedBy: ownerSubject }), rules))).toBe("forbidden");
      expect(await refusal(issue({ issuedBy: ownerSubject }))).toBe("forbidden");
      expect((await issue()).issuedBy).toBeNull();
    });

    it("keeps a document for the Site's retention period, fixed when it is issued", async () => {
      const pool = await requirePhiTestDatabase();
      await setPhisBillingRetentionYears(pool, site.id, 8);
      try {
        expect((await issue({ issuedAt: "2026-03-01T10:00:00Z" })).retainUntil).toBe("2035-01-01T00:00:00.000Z");
      } finally {
        await setPhisBillingRetentionYears(pool, site.id, 10);
      }
      expect((await issue({ issuedAt: "2026-03-01T10:00:00Z" })).retainUntil).toBe("2037-01-01T00:00:00.000Z");
    });

    it("counts an Add-on document's retention in the Site's time zone with the Site's years, in its preview too", async () => {
      const pool = await requirePhiTestDatabase();
      const retained = async (issuedAt: string) => {
        const { idempotencyKey: _key, file: _file, ...preview } = issueInput({ issuedAt });
        return [(await issue({ issuedAt })).retainUntil, (await preparePhisBillingPreview(issuerActor(), preview, rules)).record.retainUntil];
      };
      await setPhisBillingRetentionYears(pool, site.id, 8);
      try {
        // 31 December in UTC, 1 January in Zurich: issued in 2027 there, kept until 1 January 2036 there.
        await updateSiteTimeZone(site.id, "Europe/Zurich");
        expect(await retained("2026-12-31T23:30:00Z")).toEqual(["2035-12-31T23:00:00.000Z", "2035-12-31T23:00:00.000Z"]);
        // 1 January in UTC, still 31 December in New York: issued in 2026 there, kept until 1 January 2035 there.
        await updateSiteTimeZone(site.id, "America/New_York");
        expect(await retained("2027-01-01T03:00:00Z")).toEqual(["2035-01-01T05:00:00.000Z", "2035-01-01T05:00:00.000Z"]);
      } finally {
        await updateSiteTimeZone(site.id, "UTC");
        await setPhisBillingRetentionYears(pool, site.id, 10);
      }
    });

    it("tells payments:v1 when a subscription period's invoice becomes available, is credited in full, or is voided", async () => {
      const pool = await requirePhiTestDatabase();
      await pool.query(`INSERT INTO phis.payment_profiles (site_id, key, provider_addon_id, draft, merchant_identity)
        VALUES ($1, 'period', $2, $3::jsonb, 'acct_period') ON CONFLICT DO NOTHING`,
      [site.id, PROVIDER, JSON.stringify({ key: "period", providerKey: `${PROVIDER}/test`, mode: "test", credentialReferences: {}, grants: [], observers: [] })]);
      const subscriptionId = randomUUID();
      await pool.query(`INSERT INTO phis.payment_subscriptions (id, site_id, consumer_addon_id, profile_key, idempotency_key, request, record)
        VALUES ($1, $2, $3, 'period', $4, '{}'::jsonb, $5::jsonb)`, [subscriptionId, site.id, SELLER, randomUUID(),
        JSON.stringify({ id: subscriptionId, reference: `SUB-${subscriptionId.slice(0, 8)}`, status: "canceled", collection: { mode: "invoice", leadDays: 14, dueDays: 30 }, graceDays: 7 })]);
      const sync = vi.mocked(syncPhisPaymentSubscriptionPeriodDocument);
      const synced = () => sync.mock.calls.map(([, input]) => [input.subscriptionId, input.periodIndex]);
      const bytes = new TextEncoder().encode("%PDF-1.7 period");
      const attach = (documentId: string) => attachPhisBillingFile(issuerActor(), { documentId, contentType: "application/pdf", byteSize: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"), body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }) });
      sync.mockClear();
      const invoice = await issue({ subscription: { subscriptionId, periodIndex: 0 } });
      // Pending: nothing asks for the period yet.
      expect(synced()).toEqual([]);
      await attach(invoice.id);
      expect(synced()).toEqual([[subscriptionId, 0]]);
      await issue({ kind: "credit-note", correctsId: invoice.id, content: chf("3600") as PhisBillingDocumentIssueInput["content"] });
      expect(synced()).toEqual([[subscriptionId, 0], [subscriptionId, 0]]);
      const pending = await issue({ subscription: { subscriptionId, periodIndex: 1 } });
      await voidPhisBillingDocument(issuerActor(), { documentId: pending.id, reason: "replaced" });
      expect(synced().at(-1)).toEqual([subscriptionId, 1]);
      // Neither another kind nor an invoice without a period is a period's invoice.
      sync.mockClear();
      await attach((await issue({ subscription: { subscriptionId, periodIndex: null } })).id);
      await attach((await issue()).id);
      expect(synced()).toEqual([]);
      // A subscription of another seller is not one this sale may name.
      expect(await refusal(issue({ subscription: { subscriptionId, periodIndex: 0 }, consumerAddonId: undefined }))).toBe("invalid_input");
    });
    it("answers list rows with the due date and the corrected invoice's number, never the content", async () => {
      const dueAt = "2026-07-01T00:00:00.000Z";
      const invoice = await issue({ content: chf("3600", { payment: billingPayment({ dueAt, payRoute: "pay-invoice" }) }) as PhisBillingDocumentIssueInput["content"] });
      const reminder = await issue({ kind: "reminder", correctsId: invoice.id, content: reminderContent("3600") });
      const receipt = await issue({ kind: "receipt", series: undefined, file: "none" });
      const rows = await phisBillingListRows(site.id, [invoice, reminder, receipt]);
      expect(rows.map(row => [row.id, row.dueAt, row.correctsNumber, row.payPath])).toEqual([
        [invoice.id, dueAt, null, null], [reminder.id, "2026-07-15T00:00:00.000Z", invoice.number, null], [receipt.id, null, null, null]]);
      expect(rows.every(row => !("content" in row))).toBe(true);
      // A pending invoice, or one whose issuer is not installed with the route, is offered no payment link.
      expect((await phisBillingListRows(site.id, [invoice], { payLinks: true }))[0]!.payPath).toBeNull();
    });
  });

  describe("the file, voiding and payment state", () => {
    it("takes the declared PDF once, refusing another size or digest", async () => {
      const invoice = await issue();
      expect(invoice.status).toBe("pending");
      const bytes = new TextEncoder().encode("%PDF-1.7 pgtest invoice");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const body = () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
      const attach = (byteSize: number, digest: string) => attachPhisBillingFile(issuerActor(), { documentId: invoice.id, contentType: "application/pdf", byteSize, sha256: digest, body: body() });
      expect(await refusal(attach(bytes.byteLength, "0".repeat(64)))).toBe("invalid_input");
      expect(await refusal(attach(bytes.byteLength + 1, sha256))).toBe("invalid_input");
      expect(await refusal(attach(bytes.byteLength - 1, sha256))).toBe("invalid_input");
      expect(await refusal(attachPhisBillingFile(addonActor(OTHER), { documentId: invoice.id, contentType: "application/pdf", byteSize: bytes.byteLength, sha256, body: body() }))).toBe("not_found");
      const available = await attach(bytes.byteLength, sha256);
      expect(available).toMatchObject({ status: "available", file: { contentType: "application/pdf", byteSize: bytes.byteLength, sha256 } });
      expect(await refusal(attach(bytes.byteLength, sha256))).toBe("invalid_state");
      const stored = await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, invoice.id);
      const stream = await readPhisBillingFile(site.id, site.key, stored!.storageKey!);
      expect(Buffer.from(await new Response(stream).arrayBuffer()).toString()).toBe("%PDF-1.7 pgtest invoice");
      expect(await refusal(voidPhisBillingDocument(issuerActor(), { documentId: invoice.id, reason: "wrong" }))).toBe("invalid_state");
    });

    it("voids a pending document, keeping its number, and the job voids one left without its file", async () => {
      const pending = await issue();
      const voided = await voidPhisBillingDocument(issuerActor(), { documentId: pending.id, reason: "withdrawn" });
      expect(voided).toMatchObject({ status: "voided", number: pending.number });
      expect(voided.flags & PhisBillingDocumentFlag.Voided).toBeTruthy();
      const stale = await issue();
      const pool = await requirePhiTestDatabase();
      await pool.query("UPDATE phis.billing_documents SET created_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [stale.id]);
      const fresh = await issue();
      expect(await voidIncompletePhisBillingDocuments(listeners, 1000)).toBeGreaterThanOrEqual(1);
      const after = await readPhisBillingDocument(pool, site.id, stale.id);
      expect(after!.record.status).toBe("voided");
      expect(after!.voidReason).toBe("not completed");
      expect((await readPhisBillingDocument(pool, site.id, fresh.id))!.record.status).toBe("pending");
    });

    const transfer = (minor: string, at = "2026-06-10T00:00:00Z") => ({ at, minor, method: "transfer" as const, paymentId: null, reference: "camt.054 1", recordedBy: null });
    const settle = (documentId: string, minor: string, key: string = randomUUID(), actor = issuerActor(), at?: string) =>
      recordPhisBillingSettlement(actor, { documentId, settlement: transfer(minor, at), idempotencyKey: key });

    it("records settlements by the issuer only, derives the payment state, and answers a repeated key", async () => {
      const invoice = await issue();
      const part = await settle(invoice.id, "1000", "k1");
      expect(part.paymentState).toEqual({ state: "partially-paid", paidMinor: "1000", at: "2026-06-10T00:00:00.000Z" });
      expect(part.settlements).toEqual([{ at: "2026-06-10T00:00:00.000Z", minor: "1000", method: "transfer", paymentId: null, reference: "camt.054 1", recordedBy: null,
        recordedAt: expect.any(String) }]);
      expect((await settle(invoice.id, "1000", "k1")).version).toBe(part.version);
      expect(await refusal(settle(invoice.id, "999", "k1"))).toBe("idempotency_conflict");
      expect(await refusal(settle(invoice.id, "2601"))).toBe("invalid_input");
      expect(await refusal(settle(invoice.id, "100", randomUUID(), addonActor(SELLER)))).toBe("not_found");
      expect(await refusal(recordPhisBillingSettlement(issuerActor(), { documentId: invoice.id, idempotencyKey: randomUUID(),
        settlement: { ...transfer("100"), method: "payment" } }))).toBe("invalid_input");
      expect(await refusal(recordPhisBillingSettlement(issuerActor(), { documentId: invoice.id, idempotencyKey: randomUUID(),
        settlement: { ...transfer("100"), method: "payment", paymentId: randomUUID() } }))).toBe("invalid_input");
      const paid = await settle(invoice.id, "2600", randomUUID(), issuerActor(), "2026-06-20T00:00:00Z");
      expect(paid.paymentState).toEqual({ state: "paid", paidMinor: "3600", at: "2026-06-20T00:00:00.000Z" });
      expect(await refusal(settle(invoice.id, "1"))).toBe("invalid_input");
      expect((await listPhisBillingDocumentsFor(issuerActor(), { paymentStates: ["paid"] })).documents.some(document => document.id === invoice.id)).toBe(true);
      const receipt = await issue({ kind: "receipt", series: undefined, file: "none" });
      expect(await refusal(settle(receipt.id, "1"))).toBe("invalid_state");
    });

    it("records who settled it by hand only as the acting person, and stops at the settlement limit", async () => {
      const invoice = await issue({ content: chf("1000") as PhisBillingDocumentIssueInput["content"] });
      const byHand = await recordPhisBillingSettlement(addonActor(ISSUER, owner), { documentId: invoice.id, idempotencyKey: randomUUID(),
        settlement: { ...transfer("1"), recordedBy: ownerSubject } });
      expect(byHand.settlements[0]!.recordedBy).toBe(ownerSubject);
      expect(await refusal(recordPhisBillingSettlement(addonActor(ISSUER, stranger), { documentId: invoice.id, idempotencyKey: randomUUID(),
        settlement: { ...transfer("1"), recordedBy: ownerSubject } }))).toBe("forbidden");
      for (let index = 1; index < 100; index += 1) await settle(invoice.id, "1");
      expect((await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, invoice.id))!.record.settlements).toHaveLength(100);
      expect(await refusal(settle(invoice.id, "1"))).toBe("invalid_state");
    });

    it("writes off what is open, by the issuer, once, and never a paid document", async () => {
      const invoice = await issue();
      await settle(invoice.id, "600");
      expect(await refusal(writeOffPhisBillingDocument(addonActor(SELLER), { documentId: invoice.id, reason: "Insolvent", at: "2026-09-01T00:00:00Z" }))).toBe("not_found");
      const off = await writeOffPhisBillingDocument(addonActor(ISSUER, owner), { documentId: invoice.id, reason: "Insolvent", at: "2026-09-01T00:00:00Z", recordedBy: ownerSubject });
      expect(off.paymentState).toEqual({ state: "written-off", paidMinor: "600", at: "2026-09-01T00:00:00.000Z" });
      expect(off.writtenOff).toEqual({ at: "2026-09-01T00:00:00.000Z", reason: "Insolvent", recordedBy: ownerSubject });
      expect(await refusal(writeOffPhisBillingDocument(issuerActor(), { documentId: invoice.id, reason: "Again", at: "2026-09-02T00:00:00Z" }))).toBe("invalid_state");
      expect(await refusal(settle(invoice.id, "100"))).toBe("invalid_state");
      const paid = await issue({ content: chf("100") as PhisBillingDocumentIssueInput["content"] });
      await settle(paid.id, "100");
      expect(await refusal(writeOffPhisBillingDocument(issuerActor(), { documentId: paid.id, reason: "No", at: "2026-09-01T00:00:00Z" }))).toBe("invalid_state");
    });

    it("lists what is open and overdue, by number, issuer and issue range", async () => {
      const reference = `S-OPEN-${randomUUID().slice(0, 8)}`;
      const overdue = await issue({ reference, content: chf("500", { payment: billingPayment({ dueAt: "2026-06-15T00:00:00.000Z" }) }) as PhisBillingDocumentIssueInput["content"] });
      const later = await issue({ reference, content: chf("500", { payment: billingPayment({ dueAt: "2026-08-15T00:00:00.000Z" }) }) as PhisBillingDocumentIssueInput["content"] });
      const settled = await issue({ reference, content: chf("500", { payment: billingPayment({ dueAt: "2026-06-15T00:00:00.000Z" }) }) as PhisBillingDocumentIssueInput["content"] });
      await settle(settled.id, "500");
      const list = (query: Parameters<typeof listPhisBillingDocumentsFor>[1]) =>
        listPhisBillingDocumentsFor(addonActor(SELLER), { references: [reference], ...query }).then(page => page.documents.map(document => document.id).sort());
      expect(await list({ paymentStates: ["open", "partially-paid"], dueBefore: "2026-07-01T00:00:00Z" })).toEqual([overdue.id]);
      expect(await list({ dueAfter: "2026-07-01T00:00:00Z" })).toEqual([later.id]);
      expect(await list({ number: later.number! })).toEqual([later.id]);
      expect(await list({ issuerAddonId: ISSUER })).toHaveLength(3);
      expect(await list({ issuerAddonId: OTHER })).toEqual([]);
      expect(await list({ issuedFrom: "2026-06-01T10:00:00Z", issuedTo: "2026-06-01T10:00:01Z" })).toHaveLength(3);
      expect(await list({ issuedTo: "2026-06-01T10:00:00Z" })).toEqual([]);
      expect(await refusal(listPhisBillingDocumentsFor(addonActor(SELLER), { paymentStates: ["late" as never] }))).toBe("invalid_input");
      expect(overdue.dueAt).toBe("2026-06-15T00:00:00.000Z");
    });

    it("hands the issuer and the seller the stored file, nobody else, and nothing while pending or without a file", async () => {
      const invoice = await issue();
      expect(await refusal(readPhisBillingDocumentFile(issuerActor(), invoice.id))).toBe("invalid_state");
      const bytes = new TextEncoder().encode("%PDF-1.7 pgtest readFile");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await attachPhisBillingFile(issuerActor(), { documentId: invoice.id, contentType: "application/pdf", byteSize: bytes.byteLength, sha256,
        body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }) });
      for (const actor of [issuerActor(), addonActor(SELLER)]) {
        const file = (await readPhisBillingDocumentFile(actor, invoice.id))!;
        expect(file).toMatchObject({ contentType: "application/pdf", byteSize: bytes.byteLength, sha256 });
        expect(Buffer.from(await new Response(file.body).arrayBuffer()).toString()).toBe("%PDF-1.7 pgtest readFile");
      }
      expect(await readPhisBillingDocumentFile(addonActor(OTHER), invoice.id)).toBeNull();
      expect(await readPhisBillingDocumentFile(personActor(owner, true), invoice.id)).toBeNull();
      const receipt = await issue({ kind: "receipt", series: undefined, file: "none" });
      expect(await readPhisBillingDocumentFile(issuerActor(), receipt.id)).toBeNull();
    });
  });

  describe("reading and opening", () => {
    it("lets a person read and open their own, staff everything, an Add-on what it issued or sold", async () => {
      // The newest of the person's documents, so the first page holds it.
      const own = await issue({ kind: "confirmation", series: undefined, file: "none", reference: "S-ACCESS", issuedAt: "2029-01-01T10:00:00Z" });
      const listOwn = await listPhisBillingDocumentsFor(personActor(owner), { subject: ownerSubject });
      expect(listOwn.documents.some(document => document.id === own.id)).toBe(true);
      expect(await refusal(listPhisBillingDocumentsFor(personActor(stranger), { subject: ownerSubject }))).toBe("forbidden");
      expect((await listPhisBillingDocumentsFor(personActor(stranger, true), { subject: ownerSubject })).documents.length).toBeGreaterThan(0);
      expect(await getPhisBillingDocumentFor(personActor(stranger), own.id)).toBeNull();
      expect((await getPhisBillingDocumentFor(personActor(owner), own.id))!.id).toBe(own.id);
      expect((await getPhisBillingDocumentFor(addonActor(SELLER), own.id))!.id).toBe(own.id);
      expect(await getPhisBillingDocumentFor(addonActor(OTHER), own.id)).toBeNull();
      expect((await listPhisBillingDocumentsFor(addonActor(OTHER), {})).documents).toEqual([]);
      expect((await listPhisBillingDocumentsFor(addonActor(SELLER), { references: ["S-ACCESS"] })).documents.map(document => document.id)).toEqual([own.id]);
      const opened = await openPhisBillingDocument(personActor(owner), { documentId: own.id, disposition: "inline" });
      const url = new URL(opened.url);
      expect(url.pathname).toBe(`/api/site/billing-documents/${own.id}/file`);
      expect(verifyPhisBillingOpen(site.id, own.id, { d: url.searchParams.get("d"), e: url.searchParams.get("e"), s: url.searchParams.get("s") })).toBe("inline");
      expect(await refusal(openPhisBillingDocument(personActor(stranger), { documentId: own.id, disposition: "inline" }))).toBe("not_found");
      expect((await openPhisBillingDocument(personActor(stranger, true), { documentId: own.id, disposition: "attachment", ttlSeconds: 900 })).url).toContain("d=attachment");
      expect(await refusal(openPhisBillingDocument(personActor(owner), { documentId: own.id, disposition: "inline", ttlSeconds: 901 }))).toBe("invalid_input");
      expect(await refusal(openPhisBillingDocument(addonActor(SELLER), { documentId: own.id, disposition: "inline" }))).toBe("not_found");
      const pending = await issue();
      expect(await refusal(openPhisBillingDocument(personActor(owner), { documentId: pending.id, disposition: "inline" }))).toBe("invalid_state");
    });

    it("pages newest first with a cursor and filters by kind", async () => {
      const first = await listPhisBillingDocumentsFor(addonActor(ISSUER), { limit: 2 });
      expect(first.documents).toHaveLength(2);
      expect(first.cursor).not.toBeNull();
      const second = await listPhisBillingDocumentsFor(addonActor(ISSUER), { limit: 2, cursor: first.cursor });
      expect(second.documents.some(document => first.documents.some(other => other.id === document.id))).toBe(false);
      expect((await listPhisBillingDocumentsFor(addonActor(ISSUER), { kinds: ["receipt"] })).documents.every(document => document.kind === "receipt")).toBe(true);
      expect(await refusal(listPhisBillingDocumentsFor(addonActor(ISSUER), { limit: 101 }))).toBe("invalid_input");
    });

    it("owes billing-document.changed to the source and the seller that listen", async () => {
      const pool = await requirePhiTestDatabase();
      const document = await issue({ kind: "confirmation", series: undefined, file: "none", reference: "S-EVENT" });
      const { rows } = await pool.query<{ addon_id: string; subject_kind: string; payload: { documentId: string; reference: string; version: number } }>(
        "SELECT addon_id, subject_kind, payload FROM phis.addon_event_outbox WHERE site_id = $1 AND event = 'billing-document.changed' AND payload->>'documentId' = $2 ORDER BY addon_id",
        [site.id, document.id]);
      expect(rows.map(row => row.addon_id)).toEqual([ISSUER, SELLER]);
      expect(rows[0]).toMatchObject({ subject_kind: "billing-document", payload: { documentId: document.id, reference: "S-EVENT", version: 1 } });
    });

    it("delivers a document and what corrects it on one line", async () => {
      const invoice = await issue({ reference: "S-LINE" });
      const credit = await issue({ kind: "credit-note", correctsId: invoice.id, reference: "S-LINE" });
      const lines = (await listPendingPhisAddonEvents({ addonId: SELLER, siteId: site.id, limit: 1000 }))
        .filter(row => [invoice.id, credit.id].includes(row.payload.documentId as string)).map(row => row.line);
      expect(lines.length).toBeGreaterThan(1);
      expect(new Set(lines)).toEqual(new Set([`document:${invoice.id}`]));
    });

    it("owes it nothing to an Add-on the Site has disabled", async () => {
      const pool = await requirePhiTestDatabase();
      const setFlags = (flags: number) => pool.query("UPDATE phis.site_server_addons SET flags = $3 WHERE site_id = $1 AND addon_id = $2", [site.id, SELLER, flags]);
      await setFlags(0);
      try {
        const document = await issue({ kind: "confirmation", series: undefined, file: "none", reference: "S-EVENT-OFF" });
        const { rows } = await pool.query<{ addon_id: string }>(
          "SELECT addon_id FROM phis.addon_event_outbox WHERE site_id = $1 AND event = 'billing-document.changed' AND payload->>'documentId' = $2",
          [site.id, document.id]);
        expect(rows.map(row => row.addon_id)).toEqual([ISSUER]);
      } finally {
        await setFlags(1);
      }
    });
  });

  describe("detaching and retention", () => {
    it("detaches a person's documents when they are deleted, and owes billing-document.changed for each", async () => {
      const pool = await requirePhiTestDatabase();
      const theirs = await issue({ kind: "confirmation", series: undefined, file: "none", subject: leavingSubject });
      await deletePhisAccount(pool, { userId: leaving, siteId: null, userRemovedListeners: [], billingListeners: listeners() });
      const detached = await readPhisBillingDocument(pool, site.id, theirs.id);
      expect(detached!.subjectId).toBeNull();
      expect(detached!.record.subject).toBeNull();
      expect(detached!.record.flags & PhisBillingDocumentFlag.Detached).toBeTruthy();
      expect(detached!.record.version).toBe(theirs.version + 1);
      expect((await getPhisBillingDocumentFor(personActor(stranger, true), theirs.id))!.flags & PhisBillingDocumentFlag.Detached).toBeTruthy();
      const { rows } = await pool.query<{ addon_id: string; payload: { documentId: string; version: number } }>(
        `SELECT addon_id, payload FROM phis.addon_event_outbox
          WHERE site_id = $1 AND event = 'billing-document.changed' AND payload->>'documentId' = $2 AND (payload->>'version')::int = $3
          ORDER BY addon_id`,
        [site.id, theirs.id, theirs.version + 1]);
      expect(rows.map(row => row.addon_id)).toEqual([ISSUER, SELLER]);
    });

    it("removes a document whose retention has ended, but not an invoice a kept credit note refers to", async () => {
      const pool = await requirePhiTestDatabase();
      const old = await issue({ kind: "confirmation", series: undefined, file: "none", subject: null });
      const invoice = await issue({ subject: null });
      await issue({ kind: "credit-note", correctsId: invoice.id, subject: null, content: chf("100") as PhisBillingDocumentIssueInput["content"] });
      await pool.query("UPDATE phis.billing_documents SET retain_until = NOW() - INTERVAL '1 day' WHERE id = ANY($1::uuid[])", [[old.id, invoice.id]]);
      expect(await removeExpiredPhisBillingDocuments(1000)).toBeGreaterThanOrEqual(1);
      expect(await readPhisBillingDocument(pool, site.id, old.id)).toBeNull();
      expect(await readPhisBillingDocument(pool, site.id, invoice.id)).not.toBeNull();
    });

    it("removes an expired credit note first and its invoice in the next run", async () => {
      const pool = await requirePhiTestDatabase();
      const invoice = await issue({ subject: null });
      const note = await issue({ kind: "credit-note", correctsId: invoice.id, subject: null, content: chf("100") as PhisBillingDocumentIssueInput["content"] });
      // The invoice's retention ends first: listed by that date alone, its removal would be refused.
      await pool.query("UPDATE phis.billing_documents SET retain_until = NOW() - INTERVAL '2 days' WHERE id = $1::uuid", [invoice.id]);
      await pool.query("UPDATE phis.billing_documents SET retain_until = NOW() - INTERVAL '1 day' WHERE id = $1::uuid", [note.id]);
      await removeExpiredPhisBillingDocuments(1000);
      expect(await readPhisBillingDocument(pool, site.id, note.id)).toBeNull();
      expect(await readPhisBillingDocument(pool, site.id, invoice.id)).not.toBeNull();
      await removeExpiredPhisBillingDocuments(1000);
      expect(await readPhisBillingDocument(pool, site.id, invoice.id)).toBeNull();
    });
  });

  describe("a Site purge", () => {
    it("removes a Site's documents with it, credit notes and the invoices they correct alike", async () => {
      const pool = await requirePhiTestDatabase();
      const purged = await createPhiTestSite("billing-purge");
      await pool.query(`INSERT INTO phis.site_server_addons (site_id, addon_id, flags, configuration_status) VALUES ($1, $2, 1, 'ready')`, [purged.id, ISSUER]);
      await allowPhisBillingSource(pool, purged.id, ISSUER, ALL_KINDS);
      await createPhisBillingSeries(purged.id, { key: "invoice", label: "Invoices", template: "P-{x}", reset: "none", kinds: ["invoice", "credit-note"], sources: [ISSUER] }, [ISSUER]);
      const actor: PhisBillingActor = { siteId: purged.id, addonId: ISSUER, actorUserId: null, billingStaff: async () => false, listeners };
      const invoice = await issuePhisBillingDocument(actor, issueInput({ subject: null, consumerAddonId: undefined }), rules);
      await issuePhisBillingDocument(actor, issueInput({ subject: null, consumerAddonId: undefined, kind: "credit-note", correctsId: invoice.id,
        content: chf("100") as PhisBillingDocumentIssueInput["content"] }), rules);
      await pool.query("DELETE FROM phis.addon_event_outbox WHERE site_id = $1", [purged.id]);
      await pool.query("DELETE FROM phis.sites WHERE id = $1", [purged.id]);
      expect((await pool.query("SELECT 1 FROM phis.billing_documents WHERE site_id = $1", [purged.id])).rowCount).toBe(0);
    });
  });

  describe("the Provider's documents", () => {
    it("archives what is ready, asks again for what is pending, collects a refund's credit note, and fails what was given up", async () => {
      const pool = await requirePhiTestDatabase();
      await pool.query(`INSERT INTO phis.payment_profiles (site_id, key, provider_addon_id, draft, merchant_identity)
        VALUES ($1, 'docs', $2, $3::jsonb, 'acct_docs')`, [site.id, PROVIDER, JSON.stringify({ key: "docs", providerKey: `${PROVIDER}/test`, mode: "test", credentialReferences: {}, grants: [], observers: [] })]);
      const paymentId = randomUUID();
      const features = { captureModes: ["automatic"], checkoutKinds: ["redirect"], flags: 0, pricing: { bases: ["final"], tax: ["none"], maxDiscounts: 0, promotionCodes: "none", flags: 0, merchantOfRecord: null },
        stored: null, checkoutExpiry: null, collection: null,
        currency: { amounts: "single", conversion: "none", conversionCurrencies: [], conversionCost: null, settlementCurrencies: [], flags: 0 },
        documents: { kinds: [
          { kind: "invoice", flags: PhisPaymentDocumentFeatureFlag.Fetchable | PhisPaymentDocumentFeatureFlag.Delayed },
          { kind: "receipt", flags: PhisPaymentDocumentFeatureFlag.Fetchable },
          { kind: "credit-note", flags: PhisPaymentDocumentFeatureFlag.Fetchable },
        ], issuer: { kind: "provider", name: "Link, LLC", taxId: null } } };
      const record = { id: paymentId, reference: "2611-DOCS", profileKey: "docs", mode: "test", amount: { currency: "CHF", minor: "1900" }, pricing: { basis: "final", tax: "none" },
        totals: null, captureMode: "automatic", status: "captured", authorizedMinor: "0", capturedMinor: "1900", refundedMinor: "500", authorizationExpiresAt: null,
        checkout: null, flags: 0, version: 3, lastObservedAt: null, initiator: "customer", storedMethodId: null, subscriptionId: null, periodIndex: null };
      await pool.query(`INSERT INTO phis.payments (id, site_id, consumer_addon_id, profile_key, provider_key, merchant_identity, profile_revision, currency_exponent,
          method_features, binding, record, document_subject, document_label)
        VALUES ($1, $2, $3, 'docs', $4, 'acct_docs', 1, 2, $5::jsonb, $6::jsonb, $7::jsonb, $8, 'Order 2611-DOCS')`,
      [paymentId, site.id, SELLER, `${PROVIDER}/test`, JSON.stringify(features), JSON.stringify({ reference: "cs_docs", data: {} }), JSON.stringify(record), ownerSubject]);
      const refundId = randomUUID();
      await pool.query(`INSERT INTO phis.payment_refunds (id, payment_id, remote_reference, binding, record) VALUES ($1, $2, 're_docs', $3::jsonb, $4::jsonb)`,
        [refundId, paymentId, JSON.stringify({ reference: "re_docs", data: {} }), JSON.stringify({ id: refundId, paymentId, amount: { currency: "CHF", minor: "500" }, additions: null, status: "succeeded" })]);

      const listed = new Map<string, PhisPaymentProviderDocument>();
      const put = (reference: string, kind: PhisPaymentProviderDocument["kind"], state: "ready" | "pending", refund: string | null = null) => listed.set(reference, {
        reference, kind, number: `${kind}-1`, issuer: { kind: "provider", name: "Link, LLC", taxId: "CHE-999" }, issuedAt: "2026-11-27T10:00:00Z",
        total: { currency: "CHF", minor: refund ? "500" : "1900" }, presentment: refund ? null : { currency: "EUR", minor: "2060" }, state, refund: refund ? { reference: refund, data: {} } : null,
      });
      put("in_1", "invoice", "pending"); put("ch_1", "receipt", "ready");
      const fetched: string[] = [];
      const provider = {
        listDocuments: async () => [...listed.values()],
        fetchDocument: async ({ reference }: { reference: string }) => {
          fetched.push(reference);
          const bytes = new TextEncoder().encode(`%PDF ${reference}`);
          return { contentType: "application/pdf" as const, byteSize: null, body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }) };
        },
      } as unknown as PhisPaymentProviderV1;
      const collect = phisProviderDocumentCollector(listeners);
      const payment = (await readPhisPayment(pool, site.id, paymentId))!;
      const profile = (await readPhisPaymentProfile(pool, site.id, "docs"))!;
      const task = (refund: string | null) => ({ id: "0", siteId: site.id, siteKey: site.key, consumerAddonId: SELLER, paymentId, refundId: refund, kind: "documents" as const,
        attempts: 0, createdAt: new Date().toISOString(), factAt: new Date().toISOString(), leaseToken: randomUUID() });
      const run = (refund: string | null) => collect({ task: task(refund), payment, profile, provider, signal: new AbortController().signal });

      expect(await run(null)).toBe("partial");
      expect(fetched).toEqual(["ch_1"]);
      put("in_1", "invoice", "ready");
      expect(await run(null)).toBe("done");
      expect(fetched).toEqual(["ch_1", "in_1"]);
      expect(await run(null)).toBe("done");
      expect(fetched).toHaveLength(2);
      const archived = await listPhisBillingDocumentsFor(personActor(owner, true), { paymentId });
      expect(archived.documents.map(document => [document.kind, document.status]).sort()).toEqual([["invoice", "available"], ["receipt", "available"]]);
      const invoice = archived.documents.find(document => document.kind === "invoice")!;
      expect(invoice).toMatchObject({ source: { kind: "provider", addonId: PROVIDER }, consumerAddonId: SELLER, reference: "2611-DOCS", label: "Order 2611-DOCS",
        subject: ownerSubject, presentment: { currency: "EUR", minor: "2060" }, issuer: { kind: "provider", name: "Link, LLC" } });
      const { rows } = await pool.query<{ addon_id: string }>("SELECT DISTINCT addon_id FROM phis.addon_event_outbox WHERE site_id = $1 AND payload->>'documentId' = $2", [site.id, invoice.id]);
      expect(rows.map(row => row.addon_id)).toEqual([SELLER]);

      expect(await run(refundId)).toBe("partial");
      put("cn_1", "credit-note", "pending", "re_docs");
      expect(await run(refundId)).toBe("partial");
      await failPhisProviderDocuments(site.id, paymentId, refundId, listeners);
      const failed = (await listPhisBillingDocumentsFor(personActor(owner, true), { paymentId, kinds: ["credit-note"] })).documents[0]!;
      expect(failed.status).toBe("failed");
      expect((await retryPhisProviderDocument(site.id, failed.id, listeners))!.status).toBe("pending");
      put("cn_1", "credit-note", "ready", "re_docs");
      expect(await run(refundId)).toBe("done");
      expect((await getPhisBillingDocumentFor(personActor(owner), failed.id))!.status).toBe("available");
    });
  });
});
