import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PhisNoticeFlag } from "@phis/contracts/notices";
import { PhisBillingDocumentFlag, type PhisBillingDocumentIssueInput, type PhisBillingDocumentKind } from "@phis/contracts/billing";
import { PhisBillingRenderInputFlag, PhisBillingRendererFlag, type PhisBillingRenderInput, type PhisBillingRendererV1 } from "@phis/contracts/billing-renderer";
import { PhisSiteAddressFlags } from "@phis/contracts/users";

import { changePhisBillingDeliveryByStaff, markPhisBillingDocumentMailed } from "@/lib/billing/delivery";
import { createPhisBillingSeries, issuePhisBillingDocument, recordPhisBillingSettlement, type PhisBillingActor } from "@/lib/billing/documents";
import { dunPhisBillingInvoice, listPhisBillingDunning, readPhisBillingSettings, runPhisBillingDunning, savePhisBillingSettings } from "@/lib/billing/dunning";
import { buildPhisAddonBillingCapability } from "@/lib/billing/capability";
import { PhisBillingDunningFlag, PhisBillingDunningLevelFlag } from "@/lib/billing/dunning-rules";
import { writeOffPhisBillingDocumentByStaff } from "@/lib/billing/staff";
import { recordPhisBillingFeeTax } from "@/lib/billing/dunning-tax";
import { PhisTaxEngine } from "@/lib/taxes/engine";
import { addPhisTaxRegistrations, confirmPhisTaxRateChange, proposePhisTaxRateChange, recordPhisTaxRatesFeatures } from "@/lib/taxes/rate-table";
import { PHIS_TAX_RATES_PROVIDER_KEY } from "@phis/contracts/taxes";
import { readPhisTaxProfile, setPhisTaxProfileState, writePhisTaxGrant, writePhisTaxProfile } from "./taxes.mts";
import { readPhisTaxTransaction } from "./tax-ledger.mts";
import { previewPhisBillingDocument, renderDuePhisBillingDocuments, type PhisBillingRendererResolver } from "@/lib/billing/render";
import { PhisBillingError } from "@/lib/billing/validation";
import { getPhisConfigSync } from "@/lib/config";
import type { PhisTranslationUnitRequest, PhisTranslationUnitResult } from "@/lib/translation-unit";
import {
  allowPhisBillingSource, listPhisBillingDocumentsToPrint, listPhisBillingDunningCandidates, listPhisBillingOrphanFeeTaxes, readPhisBillingDocument, writePhisBillingRenderer,
} from "./billing.mts";
import { readPhiJobCursor, writePhiJobCursor } from "./job-runs.mts";
import { ensureEntitlementSubject, findEnabledMemberOfEntitlementSubject } from "./entitlements.mts";
import { createPhisSiteAddress } from "./site-users";
import { getPool } from "@/lib/db";
import { closePhiTestPool, createPhiTestSite, createPhiTestUser, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";
import { billingContent, billingPayment, swissQrPayload } from "../../test/billing-fixtures";

vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));
vi.mock("@/lib/addons/user-events", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/addons/user-events")>(),
  schedulePhisUserEventDelivery: vi.fn(),
}));
const ISSUER = "@pgtest/dunning-issuer";
const RENDERER = "@pgtest/dunning-renderer";
const PROVIDER_KEY = "@pgtest/dunning-renderer/pdf";
// The listeners of `billing-document.changed`: the issuer, as if its manifest declared the handler.
vi.mock("@/lib/billing/capability.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/billing/capability")>(),
  listPhisBillingListeners: () => ["@pgtest/dunning-issuer"],
}));
// The Site's translation provider is never asked for real; the words stay as declared.
vi.mock("@/lib/translation-unit", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/translation-unit")>(),
  requestPhisTranslationUnit: async (input: PhisTranslationUnitRequest): Promise<PhisTranslationUnitResult> =>
    ({ translations: input.msgs, succeeded: false, outcome: "unconfigured", detectedSourceLocales: [] }),
}));

const ALL_KINDS: PhisBillingDocumentKind[] = ["invoice", "credit-note", "reminder", "receipt", "confirmation"];
const rules = { declaredKinds: ALL_KINDS, mayIssueFor: () => false, payRoutes: [] };
const TEXTS = { "title.invoice": "Invoice", previewMark: "Preview", previewNote: "Not issued; for checking only." };
const DAY = 86_400_000;

function fakeRenderer(flags: number) {
  const calls: PhisBillingRenderInput[] = [];
  const renderer: PhisBillingRendererV1 = {
    probe: async () => ({ formats: ["application/pdf"], flags, texts: TEXTS }),
    render: async (input) => {
      calls.push(input);
      return { contentType: "application/pdf", body: new Uint8Array(Buffer.from(`%PDF-1.7 ${input.document.number ?? "preview"}`)), pages: 2 };
    },
  };
  const resolveRenderer: PhisBillingRendererResolver = async () => ({ addonId: RENDERER, renderer, sourceLocale: "en" });
  return { calls, resolveRenderer };
}
const readBranding = async () => ({ logo: null, accentColor: null });

describe("billing documents Core delivers, reminds of, and previews", () => {
  let site: PhiTestSite;
  let userId: number;
  let subject: string;
  const actor = (actorUserId: number | null = null): PhisBillingActor =>
    ({ siteId: site.id, addonId: ISSUER, actorUserId, billingStaff: async () => false, listeners: () => [ISSUER] });
  const issueInput = (overrides: Partial<PhisBillingDocumentIssueInput> = {}): PhisBillingDocumentIssueInput => ({
    kind: "invoice", series: "invoice", idempotencyKey: randomUUID(), label: "Order 100", subject, reference: "R100",
    issuedAt: "2026-06-01T10:00:00Z", issuer: { kind: "merchant", name: "Phisys AG", taxId: null },
    content: billingContent({
      locale: "en",
      lines: [{ description: "Line", quantity: "1", unit: null, unitMinor: "3600", lineMinor: "3600", taxRate: null, taxCategory: "general", servicePeriod: null }],
      totals: { net: { currency: "CHF", minor: "3600" }, taxes: [], total: { currency: "CHF", minor: "3600" } }, payment: billingPayment(),
    }) as PhisBillingDocumentIssueInput["content"],
    file: "render", ...overrides,
  });
  const issue = (overrides: Partial<PhisBillingDocumentIssueInput> = {}, actorUserId: number | null = null) =>
    issuePhisBillingDocument(actor(actorUserId), issueInput(overrides), rules);
  const render = (documentId: string) => renderDuePhisBillingDocuments({ signal: AbortSignal.timeout(15_000), resolveRenderer: fakeRenderer(PhisBillingRendererFlag.SwissQrBill).resolveRenderer,
    readBranding, listeners: () => [ISSUER], documentId });
  const read = async (id: string) => (await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, id))!;
  const refusal = async (work: Promise<unknown>) => { try { await work; } catch (error) { return error instanceof PhisBillingError ? error.code : String(error); } return "accepted"; };
  const address = async (flags: number, owner: number | null = userId) => createPhisSiteAddress({ siteId: site.id, userId: owner,
    address: { companyName: null, name: "Ada Muster", line1: "Seestrasse 5", line2: null, postalCode: "8002", city: "Zürich", region: null, country: "CH", email: null, phone: null },
    flags, replaces: null, handedOut: true });
  const mails = async (documentId: string) => (await (await requirePhiTestDatabase()).query<{ occasion: string; recipient_user_id: number; locale: string }>(
    "SELECT occasion, recipient_user_id, locale FROM phis.notification_outbox WHERE site_id = $1 AND params->>'documentId' = $2", [site.id, documentId])).rows;
  const selectRenderer = async (flags: number) => writePhisBillingRenderer(await requirePhiTestDatabase(), {
    siteId: site.id, providerAddonId: RENDERER, providerKey: PROVIDER_KEY, logoAssetId: null, accentColor: null, probe: { formats: ["application/pdf"], flags, texts: TEXTS },
  });

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("dunning");
    for (const addon of [ISSUER, RENDERER]) {
      await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
        VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);
      await pool.query(`INSERT INTO phis.site_server_addons (site_id, addon_id, flags, configuration_status) VALUES ($1, $2, 1, 'ready')`, [site.id, addon]);
    }
    await allowPhisBillingSource(pool, site.id, ISSUER, ALL_KINDS);
    userId = await createPhiTestUser(site);
    subject = await ensureEntitlementSubject(pool, site.id, userId);
    await createPhisBillingSeries(site.id, { key: "invoice", label: "Invoices", template: "DUN-{YYYY}-{xxxx}", reset: "yearly",
      kinds: ["invoice", "credit-note", "reminder"], sources: [ISSUER] }, [ISSUER]);
    await createPhisBillingSeries(site.id, { key: "reminders", label: "Reminders", template: "MAH-{YYYY}-{xxxx}", reset: "yearly",
      kinds: ["reminder"], sources: [] }, [ISSUER]);
    await selectRenderer(PhisBillingRendererFlag.SwissQrBill);
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1 AND corrects_id IS NOT NULL", [site.id]);
    await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.billing_renderers WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.addon_event_outbox WHERE site_id = $1", [site.id]);
    // Fixture-only teardown of the tax ledger; a product keeps its ledger.
    await pool.query("DELETE FROM phis.tax_transaction_lines WHERE transaction_id IN (SELECT id FROM phis.tax_transactions WHERE site_id = $1)", [site.id]);
    await pool.query("DELETE FROM phis.tax_operations WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1 AND kind = 'reversal'", [site.id]);
    await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1", [site.id]);
    for (const table of ["tax_calculations", "tax_id_checks", "tax_rate_changes", "tax_rates", "tax_registrations", "tax_profile_grants", "tax_profiles"]) {
      await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
    }
    const root = getPhisConfigSync().media?.local?.rootDir?.trim();
    if (root && path.isAbsolute(root)) await rm(path.join(root, "sites", site.key, "billing"), { recursive: true, force: true });
    await dropPhiTestSites();
    for (const addon of [ISSUER, RENDERER]) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await closePhiTestPool();
  });

  describe("the address bit PaperDocuments", () => {
    it("is stored and answered, and an entry differing only in it is another one", async () => {
      const plain = await address(PhisSiteAddressFlags.Billing);
      const paper = await address(PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.PaperDocuments);
      expect(paper.id).not.toBe(plain.id);
      expect(paper.flags & PhisSiteAddressFlags.PaperDocuments).toBe(PhisSiteAddressFlags.PaperDocuments);
      expect(plain.flags & PhisSiteAddressFlags.PaperDocuments).toBe(0);
      // The same text and the same wish: the same entry.
      expect((await address(PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.PaperDocuments)).id).toBe(paper.id);
    });
  });

  describe("delivery", () => {
    it("follows the Site's setting, and Core mails a document on e-mail once it is available, recording when", async () => {
      const invoice = await issue();
      expect(invoice.delivery).toEqual({ channel: "email", at: null });
      expect(await mails(invoice.id)).toEqual([]);
      await render(invoice.id);
      expect(await mails(invoice.id)).toEqual([{ occasion: "billing_document", recipient_user_id: userId, locale: "en" }]);
      await markPhisBillingDocumentMailed(site.id, invoice.id);
      const sent = await read(invoice.id);
      expect(sent.record.delivery).toMatchObject({ channel: "email" });
      expect(sent.record.delivery!.at).not.toBeNull();
      const events = await (await requirePhiTestDatabase()).query("SELECT payload FROM phis.addon_event_outbox WHERE site_id = $1 AND payload->>'documentId' = $2 ORDER BY id",
        [site.id, invoice.id]);
      expect(events.rows.map(row => row.payload.version)).toEqual([1, 2, 3]);
    });

    it("is paper where the buyer's address asks for it, whatever the issuer gives, unless a person issues by hand", async () => {
      const paper = await address(PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.PaperDocuments);
      expect((await issue({ buyerAddressId: paper.id, delivery: "email" })).delivery).toEqual({ channel: "paper", at: null });
      expect((await issue({ buyerAddressId: paper.id, delivery: "email", issuedBy: subject }, userId)).delivery).toEqual({ channel: "email", at: null });
      const plain = await address(PhisSiteAddressFlags.Billing);
      expect((await issue({ buyerAddressId: plain.id, delivery: "paper" })).delivery).toEqual({ channel: "paper", at: null });
    });

    it("refuses another person's address, e-mail for a guest, and a delivery on a receipt; a guest's is the issuer's to deliver", async () => {
      const stranger = await createPhiTestUser(site);
      const theirs = await address(PhisSiteAddressFlags.Billing, stranger);
      expect(await refusal(issue({ buyerAddressId: theirs.id }))).toBe("invalid_input");
      expect(await refusal(issue({ subject: null, delivery: "email" }))).toBe("invalid_input");
      expect(await refusal(issue({ kind: "receipt", series: undefined, number: "Q-1", delivery: "paper", content: billingContent({ locale: "en", payment: null }) as PhisBillingDocumentIssueInput["content"] })))
        .toBe("invalid_input");
      expect((await issue({ subject: null })).delivery).toBeNull();
      const guest = await address(PhisSiteAddressFlags.Billing | PhisSiteAddressFlags.PaperDocuments, null);
      expect((await issue({ subject: null, buyerAddressId: guest.id })).delivery).toEqual({ channel: "paper", at: null });
    });

    it("lists documents on paper to print until staff mark them sent, and lets staff move one to e-mail", async () => {
      const paper = await issue({ delivery: "paper" });
      await render(paper.id);
      const listed = async () => (await listPhisBillingDocumentsToPrint(await requirePhiTestDatabase(), site.id, { cursor: null, limit: 100 })).documents.map(entry => entry.record.id);
      expect(await listed()).toContain(paper.id);
      const { document } = await changePhisBillingDeliveryByStaff({ siteId: site.id }, paper.id, { action: "sent" });
      expect(document.delivery!.at).not.toBeNull();
      expect(await listed()).not.toContain(paper.id);
      expect(await refusal(changePhisBillingDeliveryByStaff({ siteId: site.id }, paper.id, { action: "email" }))).toBe("invalid_state");
      // A repeat answers it as it stands.
      expect((await changePhisBillingDeliveryByStaff({ siteId: site.id }, paper.id, { action: "sent" })).document.delivery).toEqual(document.delivery);

      const other = await issue({ delivery: "paper" });
      await render(other.id);
      const moved = await changePhisBillingDeliveryByStaff({ siteId: site.id }, other.id, { action: "email" });
      expect(moved.document.delivery).toEqual({ channel: "email", at: null });
      expect(await mails(other.id)).toHaveLength(1);
    });
  });

  describe("Core's dunning", () => {
    const settings = async (overrides: { firstOff?: boolean; interest?: string | null; fee?: string; feeTaxable?: boolean; dueDays?: number } = {}) => {
      const current = await readPhisBillingSettings(site.id);
      return savePhisBillingSettings({ siteId: site.id, actorUserId: userId }, {
        version: current.version, delivery: "email", dueDays: overrides.dueDays ?? 30,
        dunning: { series: "reminders", interestRate: overrides.interest ?? null, flags: overrides.feeTaxable ? PhisBillingDunningFlag.FeeTaxable : 0, levels: [
          { graceDays: 10, fees: {}, delivery: null, flags: overrides.firstOff ? PhisBillingDunningLevelFlag.Disabled : 0 },
          { graceDays: 10, fees: { CHF: overrides.fee ?? "2000" }, delivery: null, flags: PhisBillingDunningLevelFlag.Interest },
          { graceDays: 10, fees: { CHF: "3000" }, delivery: "paper", flags: PhisBillingDunningLevelFlag.Interest },
        ] },
      });
    };
    /** An open invoice that went out, due 2026-07-01. */
    const openInvoice = async () => {
      const invoice = await issue({ content: { ...issueInput().content, payment: { ...billingPayment({ iban: "CH4431999123000889012", referenceType: "qr-reference",
        reference: "21 00000 00003 13947 14300 09017" }), paymentCode: { scheme: "swiss-qr-bill", payload: swissQrPayload() } } } as PhisBillingDocumentIssueInput["content"] });
      await render(invoice.id);
      await markPhisBillingDocumentMailed(site.id, invoice.id);
      return invoice;
    };
    const day = (date: string) => new Date(`${date}T06:00:00Z`);
    const reminded = async (invoiceId: string) => (await requirePhiTestDatabase()).query<{ id: string }>(
      "SELECT id::text FROM phis.billing_documents WHERE corrects_id = $1 AND kind = 'reminder' ORDER BY issued_at", [invoiceId]);
    /** Renders a reminder and records that it went out, so the next level may follow. */
    const deliver = async (reminderId: string) => { await render(reminderId); await markPhisBillingDocumentMailed(site.id, reminderId);
      await changePhisBillingDeliveryByStaff({ siteId: site.id }, reminderId, { action: "sent" }); };

    it("refuses a series that numbers no reminders, and says what it still needs", async () => {
      const before = await readPhisBillingSettings(site.id);
      expect(before.missing).toEqual(before.version === 0 ? ["series"] : []);
      expect(await refusal(savePhisBillingSettings({ siteId: site.id, actorUserId: userId }, { ...before, version: before.version,
        dunning: { ...before.dunning, series: "nothing-here" } }))).toBe("invalid_input");
      const saved = await settings();
      expect(saved).toMatchObject({ missing: [], dunning: { series: "reminders" } });
      // Somebody saving over an older version is refused.
      expect(await refusal(savePhisBillingSettings({ siteId: site.id, actorUserId: userId }, { ...saved, version: saved.version - 1 }))).toBe("invalid_state");
    });

    it("keeps the Site's payment term, 30 days until saved, and refuses one out of range", async () => {
      const terms = (siteId: number, unauthenticated = false) => buildPhisAddonBillingCapability({
        manifest: { addonId: "terms-probe" } as never, siteId, actorUserId: null, billingStaff: async () => false, unauthenticated }).terms();
      const fresh = await createPhiTestSite("dunning-terms");
      // No settings row yet: the schema's default.
      expect(await terms(fresh.id)).toEqual({ dueDays: 30 });
      expect(await refusal(terms(fresh.id, true))).toBe("forbidden");
      expect((await settings({ dueDays: 45 })).dueDays).toBe(45);
      expect(await terms(site.id)).toEqual({ dueDays: 45 });
      expect((await readPhisBillingSettings(site.id)).dueDays).toBe(45);
      expect(await refusal(settings({ dueDays: 91 }))).toBe("invalid_input");
      expect((await settings({ dueDays: 0 })).dueDays).toBe(0);
      await settings();
    });

    it("reminds level by level, waits for each to go out and its period to pass, then ends; once per day", async () => {
      await settings({ interest: "5" });
      const pool = await requirePhiTestDatabase();
      // The invoice gives its buyer a customer number from the Site's series; every reminder prints it.
      const customers = await createPhisBillingSeries(site.id, { key: "customer", label: "Customer numbers", template: "PGD-{xxxxx}", reset: "none" }, []);
      const invoice = await openInvoice().finally(() => pool.query("UPDATE phis.billing_number_series SET flags = flags | 1, closed_at = NOW() WHERE id = $1", [customers.id]));
      expect(invoice.customerNumber).toBe("PGD-00001");
      expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-06-30"))).toEqual({ outcome: "waiting" });

      const first = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"));
      expect(first.outcome).toBe("reminded");
      // The same day again: nothing new.
      expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"))).toEqual({ outcome: "waiting" });
      const level1 = (await read(first.documentId!)).record;
      expect(level1).toMatchObject({
        // Core's reminder prints its invoice's customer number, though the Site has no prefix by now.
        kind: "reminder", number: "MAH-2026-0001", customerNumber: invoice.customerNumber, label: "Payment reminder", flags: PhisBillingDocumentFlag.IssuedByCore, issuedBy: null, correctsId: invoice.id,
        source: { kind: "addon", addonId: ISSUER }, consumerAddonId: ISSUER, subject, reference: "R100", status: "pending",
        delivery: { channel: "email", at: null }, total: { currency: "CHF", minor: "0" }, paymentState: null,
        content: { reminder: { level: 1, openMinor: "3600" }, lines: [], payment: { dueAt: new Date(day("2026-07-02").getTime() + 10 * DAY).toISOString() } },
      });
      // The invoice's code for what is asked now.
      expect(level1.content!.payment!.paymentCode!.payload.split("\n")[18]).toBe("36.00");
      // Not gone out yet: the next level waits even past its period.
      expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-20"))).toEqual({ outcome: "waiting" });
      await deliver(level1.id);
      expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-11"))).toEqual({ outcome: "waiting" });

      const second = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-13"));
      const level2 = (await read(second.documentId!)).record;
      expect(level2).toMatchObject({ label: "Reminder", content: { reminder: { level: 2, openMinor: "3600" } }, paymentState: { state: "open" } });
      const [fee, interest] = level2.content!.lines;
      expect(fee).toMatchObject({ kind: "fee", lineMinor: "2000", taxability: "outside-scope" });
      // 36.00 at 5 % from the invoice's due date (07-01) to 07-13 06:00: 12 whole days, 0.0591... -> 0.06.
      expect(interest).toMatchObject({ kind: "interest", lineMinor: "6", taxability: "outside-scope", servicePeriod: { from: "2026-07-01T00:00:00.000Z" } });
      expect(level2.total.minor).toBe("2006");
      expect(level2.content!.payment!.paymentCode!.payload.split("\n")[18]).toBe("56.06");
      await deliver(level2.id);

      const third = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-24"));
      const level3 = (await read(third.documentId!)).record;
      // The level's own channel, and interest only from where the last one stopped.
      expect(level3).toMatchObject({ label: "Final reminder", delivery: { channel: "paper", at: null }, content: { reminder: { level: 3 } } });
      expect(level3.content!.lines[1]!.servicePeriod!.from).toBe(level2.content!.lines[1]!.servicePeriod!.to);
      await render(level3.id);
      await changePhisBillingDeliveryByStaff({ siteId: site.id }, level3.id, { action: "sent" });

      expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-08-02"))).toEqual({ outcome: "waiting" });
      expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-08-04"))).toMatchObject({ outcome: "ended" });
      const ended = (await read(invoice.id)).record;
      expect(ended.flags & PhisBillingDocumentFlag.DunningEnded).toBe(PhisBillingDocumentFlag.DunningEnded);
      expect(ended.paymentState!.state).toBe("open");
      expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-09-01"))).toEqual({ outcome: "skipped" });
      expect((await reminded(invoice.id)).rows).toHaveLength(3);

      const list = await listPhisBillingDunning(site.id, { state: "ended", cursor: null, limit: 100, now: day("2026-09-01") });
      const row = list.rows.find(entry => entry.invoice.id === invoice.id)!;
      expect(row).toMatchObject({ level: 3, next: null });
      expect(row.reminders.map(entry => "content" in entry)).toEqual([false, false, false]);
    });

    it("skips the payment reminder where it is switched off", async () => {
      await settings({ firstOff: true });
      const invoice = await openInvoice();
      const first = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"));
      expect((await read(first.documentId!)).record).toMatchObject({ label: "Reminder", content: { reminder: { level: 2 } } });
    });

    describe("a reminder fee carrying VAT (FeeTaxable)", () => {
      const operator = { kind: "operator" as const };
      const engine = () => new PhisTaxEngine({ pool: getPool(), scope: { siteId: site.id, siteKey: site.key, consumerAddonId: ISSUER }, signal: AbortSignal.timeout(15_000),
        resolveProvider: async () => { throw new Error("no tax service"); }, merchantAuthorized: async () => false });
      const customer = (country: string) => ({ country, postalCode: null, region: null, addressSource: "billing" as const, taxIds: [], name: null, line1: null, line2: null, city: null });

      beforeAll(async () => {
        const pool = await requirePhiTestDatabase();
        const rates = await writePhisTaxProfile(pool, site.id, null, { key: "rates", providerKey: PHIS_TAX_RATES_PROVIDER_KEY, mode: "live", homeCountry: "CH", credentialReferences: {} }, false);
        await recordPhisTaxRatesFeatures(pool, rates);
        await addPhisTaxRegistrations(pool, site.id, "rates", { jurisdictions: ["CH"], kind: "domestic", taxId: "CHE-123.456.788 MWST", activeFrom: "2024-01-01", expiresAt: null });
        for (const row of [
          { country: "CH", region: null, category: "*", taxability: "taxable", rate: "8.1", jurisdiction: "CH", label: "MWST", flags: 0 },
          { country: "DE", region: null, category: "*", taxability: "outside-scope", rate: "0", jurisdiction: "DE", label: "-", flags: 0 },
        ] as const) {
          const change = await proposePhisTaxRateChange(pool, site.id, "rates", { kind: "open", row: { ...row }, validFrom: "2024-01-01" }, operator);
          await confirmPhisTaxRateChange(pool, site.id, change.id, operator);
        }
        await setPhisTaxProfileState(pool, (await readPhisTaxProfile(pool, site.id, "rates"))!, "enabled");
        await writePhisTaxGrant(pool, site.id, "rates", { consumerAddonId: ISSUER, operations: ["calculate", "record", "reverse", "read"], merchantActions: {} });
      });

      /** An invoice of 36.00 (tax included) whose tax was recorded through the rates profile for a buyer in `country`, gone out, due 2026-07-01. */
      const taxedInvoice = async (country: string) => {
        const calculation = await engine().calculate({ profileKey: "rates", reference: `R-${randomUUID()}`, currency: "CHF", basis: "final", taxDate: "2026-06-01",
          customer: customer(country), businessTaxIds: "charge", lineItems: [{ reference: "line-1", description: "Line", quantity: 1, unitMinor: "3600",
            taxCategory: "general", providerTaxCodes: null, product: null, payee: null }], shipping: null, discounts: [] });
        const sale = await engine().record({ calculationId: calculation.id, idempotencyKey: randomUUID() });
        const [line] = sale.lines;
        const invoice = await issue({
          taxTransactionId: sale.id,
          content: billingContent({ locale: "en", payment: billingPayment(), buyer: { ...billingContent().buyer as object, country },
            lines: [{ description: "Line", quantity: "1", unit: null, unitMinor: "3600", lineMinor: "3600", taxRate: line!.rate, taxCategory: "general",
              taxability: line!.taxability, servicePeriod: null }],
            totals: { net: { currency: "CHF", minor: String(3600 - Number(line!.taxMinor)) }, taxes: [{ rate: line!.rate, jurisdiction: line!.jurisdiction,
              taxability: line!.taxability, base: { currency: "CHF", minor: String(3600 - Number(line!.taxMinor)) }, tax: { currency: "CHF", minor: line!.taxMinor } }],
            total: { currency: "CHF", minor: "3600" } } }) as PhisBillingDocumentIssueInput["content"],
        });
        await render(invoice.id);
        await markPhisBillingDocumentMailed(site.id, invoice.id);
        return { invoice: (await read(invoice.id)).record, sale };
      };
      const operations = async () => Number((await (await requirePhiTestDatabase()).query(
        "SELECT COUNT(*) FROM phis.tax_operations WHERE site_id = $1 AND idempotency_key LIKE 'phis-dunning:%'", [site.id])).rows[0].count);

      it("records the fee's own tax through the invoice's profile and buyer, and prints it (CH, 8.1 %)", async () => {
        await settings({ firstOff: true, feeTaxable: true });
        const { invoice, sale } = await taxedInvoice("CH");
        const before = await operations();
        const { documentId } = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"));
        const reminder = (await read(documentId!)).record;
        expect(reminder.taxTransactionId).not.toBeNull();
        expect(reminder.taxTransactionId).not.toBe(sale.id);
        const fee = reminder.content!.lines.find(line => line.kind === "fee")!;
        // 20.00 including 8.1 %: 1.50 of it tax.
        expect(fee).toMatchObject({ lineMinor: "2000", taxRate: "8.1", taxability: "taxable" });
        expect(reminder.content!.totals).toEqual({ net: { currency: "CHF", minor: "1850" }, total: { currency: "CHF", minor: "2000" },
          taxes: [{ rate: "8.1", jurisdiction: "CH", taxability: "taxable", base: { currency: "CHF", minor: "1850" }, tax: { currency: "CHF", minor: "150" } }] });
        const recorded = (await readPhisTaxTransaction(await requirePhiTestDatabase(), site.id, reminder.taxTransactionId!, ISSUER))!.record;
        expect(recorded).toMatchObject({ kind: "sale", profileKey: "rates", customer: { country: "CH" }, tax: { currency: "CHF", minor: "150" } });
        expect(await operations()).toBe(before + 1);
        // Once a day, once a level: nothing recorded twice.
        expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"))).toEqual({ outcome: "waiting" });
        expect(await operations()).toBe(before + 1);

        // Staff write it off: Core reverses the fee's tax, as nobody else would.
        const written = await writeOffPhisBillingDocumentByStaff({ siteId: site.id, siteKey: site.key, timeZone: "UTC", actorUserId: userId }, reminder.id,
          { reason: "uncollectable", idempotencyKey: randomUUID() });
        expect(written.taxReversal).toBeNull();
        const reversals = await (await requirePhiTestDatabase()).query("SELECT record FROM phis.tax_transactions WHERE site_id = $1 AND kind = 'reversal' AND record->>'reversesId' = $2",
          [site.id, reminder.taxTransactionId]);
        expect(reversals.rows).toHaveLength(1);
        expect(reversals.rows[0].record.tax.minor).toBe("150");
      });

      it("prints what the calculation answers for a buyer abroad: outside-scope, still recorded", async () => {
        await settings({ firstOff: true, feeTaxable: true });
        const { invoice } = await taxedInvoice("DE");
        const { documentId } = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"));
        const reminder = (await read(documentId!)).record;
        expect(reminder.taxTransactionId).not.toBeNull();
        expect(reminder.content!.lines.find(line => line.kind === "fee")).toMatchObject({ lineMinor: "2000", taxability: "outside-scope" });
        expect(reminder.content!.totals.taxes).toEqual([{ rate: "0", jurisdiction: "DE", taxability: "outside-scope", base: { currency: "CHF", minor: "2000" },
          tax: { currency: "CHF", minor: "0" } }]);
        expect(reminder.total.minor).toBe("2000");
      });

      it("reverses the fee's tax in the same run where the invoice was paid in between, and an orphan with the next run", async () => {
        await settings({ firstOff: true, feeTaxable: true });
        const { invoice } = await taxedInvoice("CH");
        const pool = await requirePhiTestDatabase();
        let recorded: string | null = null;
        // Recorded, then the invoice is paid before the reminder is written.
        const outcome = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"), { feeTax: async (input) => {
          const tax = await recordPhisBillingFeeTax(input);
          recorded = tax!.transactionId;
          await recordPhisBillingSettlement(actor(), { documentId: invoice.id, idempotencyKey: randomUUID(),
            settlement: { at: "2026-07-01T12:00:00Z", minor: "3600", method: "transfer", paymentId: null, reference: null, recordedBy: null } });
          return tax;
        } });
        expect(outcome).toEqual({ outcome: "skipped" });
        expect(recorded).not.toBeNull();
        expect((await reminded(invoice.id)).rows).toHaveLength(0);
        const reversal = async (transactionId: string) => (await pool.query("SELECT record FROM phis.tax_transactions WHERE site_id = $1 AND kind = 'reversal' AND record->>'reversesId' = $2",
          [site.id, transactionId])).rows;
        expect((await reversal(recorded!)).map(row => row.record.tax.minor)).toEqual(["150"]);
        // Nothing left in the ledger without its document.
        expect(await listPhisBillingOrphanFeeTaxes(pool, new Date(Date.now() + 3_600_000), 100)).toEqual([]);

        // A tax a run recorded and could not take back is reversed by the next run, an hour on.
        const other = await taxedInvoice("CH");
        const orphan = await recordPhisBillingFeeTax({ siteId: site.id, siteKey: site.key, invoice: other.invoice, level: 2, feeMinor: BigInt(2000),
          description: "Reminder fee", now: day("2026-07-02"), signal: AbortSignal.timeout(15_000) });
        await pool.query("UPDATE phis.tax_operations SET created_at = NOW() - INTERVAL '2 hours' WHERE transaction_id = $1", [orphan!.transactionId]);
        expect((await listPhisBillingOrphanFeeTaxes(pool, new Date(), 100)).map(entry => entry.transactionId)).toEqual([orphan!.transactionId]);
        await runPhisBillingDunning({ signal: AbortSignal.timeout(30_000), now: day("2026-06-15") });
        expect(await reversal(orphan!.transactionId)).toHaveLength(1);
        expect(await listPhisBillingOrphanFeeTaxes(pool, new Date(Date.now() + 3_600_000), 100)).toEqual([]);
        // The next attempt records anew rather than taking the reversed one again.
        const { documentId } = await dunPhisBillingInvoice(site.id, other.invoice.id, day("2026-07-02"));
        const reminder = (await read(documentId!)).record;
        expect(reminder.taxTransactionId).not.toBe(orphan!.transactionId);
        expect(await listPhisBillingOrphanFeeTaxes(pool, new Date(Date.now() + 3_600_000), 100)).toEqual([]);
      });

      it("leaves the fee outside-scope and records nothing without the bit", async () => {
        await settings({ firstOff: true, feeTaxable: false });
        const { invoice } = await taxedInvoice("CH");
        const before = await operations();
        const { documentId } = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"));
        const reminder = (await read(documentId!)).record;
        expect(reminder.taxTransactionId).toBeNull();
        expect(reminder.content!.lines.find(line => line.kind === "fee")).toMatchObject({ lineMinor: "2000", taxability: "outside-scope", taxRate: null });
        expect(reminder.content!.totals.taxes).toEqual([]);
        expect(await operations()).toBe(before);
      });
    });

    it("refuses an issuer's writes to a reminder Core issued", async () => {
      await settings();
      const invoice = await openInvoice();
      const { documentId } = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"));
      const { voidPhisBillingDocument } = await import("@/lib/billing/documents");
      expect(await refusal(voidPhisBillingDocument(actor(), { documentId, reason: "no" }))).toBe("forbidden");
    });

    it("runs over every candidate once a day, a second run the same day issuing nothing", async () => {
      await settings();
      const invoice = await openInvoice();
      const now = day("2026-07-03");
      const first = await runPhisBillingDunning({ signal: AbortSignal.timeout(30_000), now });
      expect(first.reminded).toBeGreaterThanOrEqual(1);
      const count = (await reminded(invoice.id)).rows.length;
      expect(count).toBe(1);
      const second = await runPhisBillingDunning({ signal: AbortSignal.timeout(30_000), now });
      expect(second.reminded).toBe(0);
      expect((await reminded(invoice.id)).rows).toHaveLength(1);
    });

    it("is blocked without a renderer, tells Accounting with billing-dunning-failed, and a run that reminds again resolves it", async () => {
      const pool = await requirePhiTestDatabase();
      const notice = async () => (await pool.query<{ flags: number; severity: number; ladder_key: string | null; min_level: number; params: Record<string, string> }>(
        `SELECT flags, severity, ladder_key, min_level, params FROM phis.thread_notices
         WHERE site_id = $1 AND provider_id = '@phis/server/core' AND topic = 'billing-dunning-failed'`, [site.id])).rows[0] ?? null;
      await settings();
      const invoice = await openInvoice();
      await pool.query("DELETE FROM phis.billing_renderers WHERE site_id = $1", [site.id]);
      try {
        const now = day("2026-07-04");
        expect(await dunPhisBillingInvoice(site.id, invoice.id, now)).toEqual({ outcome: "blocked" });
        const blocked = await runPhisBillingDunning({ signal: AbortSignal.timeout(30_000), now });
        expect(blocked.blocked).toBeGreaterThanOrEqual(1);
        expect(await notice()).toMatchObject({ flags: 0, severity: 1, ladder_key: "@phis/server/core:accounting", min_level: 15 });
        expect(Number((await notice())!.params.failed)).toBeGreaterThanOrEqual(1);
      } finally {
        await selectRenderer(PhisBillingRendererFlag.SwissQrBill);
      }
      await runPhisBillingDunning({ signal: AbortSignal.timeout(30_000), now: day("2026-07-04") });
      expect((await reminded(invoice.id)).rows).toHaveLength(1);
      expect((await notice())!.flags).toBe(PhisNoticeFlag.Resolved);
    });

    it("reports a level whose reminder was withdrawn as skipped, not blocked: no billing-dunning-failed for it", async () => {
      const pool = await requirePhiTestDatabase();
      await settings();
      const invoice = await openInvoice();
      const { outcome, documentId } = await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-02"));
      expect(outcome).toBe("reminded");
      // Withdrawn as `voidIncompletePhisBillingDocuments` does with one that never completed; its key stays.
      await pool.query(`UPDATE phis.billing_documents SET status = 'voided', flags = flags | ${PhisBillingDocumentFlag.Voided} WHERE id = $1`, [documentId]);
      expect(await dunPhisBillingInvoice(site.id, invoice.id, day("2026-07-03"))).toEqual({ outcome: "skipped" });
      expect((await reminded(invoice.id)).rows).toHaveLength(1);
    });

    it("goes on where the last run stopped and round from the beginning, and settles a Site it walked past though cut short", async () => {
      const pool = await requirePhiTestDatabase();
      const job = { owner: "@phis/server", jobId: "billing.dunning", siteId: null };
      const notice = async () => (await pool.query<{ flags: number; params: Record<string, string> }>(
        `SELECT flags, params FROM phis.thread_notices
         WHERE site_id = $1 AND provider_id = '@phis/server/core' AND topic = 'billing-dunning-failed'`, [site.id])).rows[0] ?? null;
      const now = day("2026-07-05");
      const run = (limit: number) => runPhisBillingDunning({ signal: AbortSignal.timeout(30_000), now, limit });
      // Past every candidate of the Sites before this one: the walk begins with this Site.
      const beforeSite = { siteId: site.id - 1, dueAt: "9999-12-31T00:00:00.000Z", id: "ffffffff-ffff-ffff-ffff-ffffffffffff" };
      const pastAll = { siteId: 32767, dueAt: "9999-12-31T00:00:00.000Z", id: "ffffffff-ffff-ffff-ffff-ffffffffffff" };
      await settings();
      const invoice = await openInvoice();
      try {
        await pool.query("DELETE FROM phis.billing_renderers WHERE site_id = $1", [site.id]);
        let ours: Awaited<ReturnType<typeof listPhisBillingDunningCandidates>>;
        try {
          ours = (await listPhisBillingDunningCandidates(pool, now, 1000, beforeSite)).filter((candidate) => candidate.siteId === site.id);
          expect(ours.map((candidate) => candidate.id)).toContain(invoice.id);
          // Stopped on this Site's last candidate: raised, and not resolved, as the run may have stopped within it.
          await writePhiJobCursor(pool, job, beforeSite);
          const blocked = await run(ours.length);
          expect(blocked.blocked).toBeGreaterThanOrEqual(1);
          expect(await readPhiJobCursor(pool, job)).toEqual(ours.at(-1));
          expect(await notice()).toMatchObject({ flags: 0 });
        } finally {
          await selectRenderer(PhisBillingRendererFlag.SwissQrBill);
        }
        // One candidate more than the Site has: past it -- to another Site's, or round to the beginning -- and resolved,
        // though the run stops at its limit.
        await writePhiJobCursor(pool, job, beforeSite);
        await run(ours.length + 1);
        expect((await reminded(invoice.id)).rows).toHaveLength(1);
        expect((await notice())!.flags).toBe(PhisNoticeFlag.Resolved);

        // From past the last candidate, the next run goes round and takes the first.
        const first = (await listPhisBillingDunningCandidates(pool, now, 1, null))[0]!;
        await writePhiJobCursor(pool, job, pastAll);
        await run(1);
        expect(await readPhiJobCursor(pool, job)).toEqual(first);
      } finally {
        await writePhiJobCursor(pool, job, null);
      }
    });
  });

  describe("preview", () => {
    it("is refused without a renderer that declares Preview", async () => {
      await selectRenderer(PhisBillingRendererFlag.SwissQrBill);
      const { idempotencyKey: _key, file: _file, ...input } = issueInput();
      expect(await refusal(previewPhisBillingDocument(actor(), input, rules, { ...fakeRenderer(PhisBillingRendererFlag.SwissQrBill), readBranding }))).toBe("invalid_state");
    });

    it("renders what issue would, marked as a preview, without a number and without recording anything", async () => {
      const flags = PhisBillingRendererFlag.SwissQrBill | PhisBillingRendererFlag.Preview;
      await selectRenderer(flags);
      const pool = await requirePhiTestDatabase();
      const counters = async () => (await pool.query("SELECT c.series_id, c.period_year, c.next_value FROM phis.billing_number_counters c JOIN phis.billing_number_series s ON s.id = c.series_id WHERE s.site_id = $1 ORDER BY 1, 2", [site.id])).rows;
      const count = async (table: string) => Number((await pool.query(`SELECT COUNT(*) FROM phis.${table} WHERE site_id = $1`, [site.id])).rows[0].count);
      const before = { counters: await counters(), documents: await count("billing_documents"), events: await count("addon_event_outbox"), mails: await count("notification_outbox") };
      const renderer = fakeRenderer(flags);
      const payment = { ...billingPayment({ iban: "CH4431999123000889012", referenceType: "qr-reference", reference: "21 00000 00003 13947 14300 09017" }),
        paymentCode: { scheme: "swiss-qr-bill" as const, payload: swissQrPayload() } };
      const { idempotencyKey: _key, file: _file, ...input } = issueInput({ content: billingContent({ locale: "en", payment }) as PhisBillingDocumentIssueInput["content"] });
      // The content prints tax and names no recorded transaction: a preview comes before the tax is recorded.
      const preview = await previewPhisBillingDocument(actor(), input, rules, { resolveRenderer: renderer.resolveRenderer, readBranding });
      expect(preview).toMatchObject({ contentType: "application/pdf", pages: 2, byteSize: "%PDF-1.7 preview".length });
      expect(Buffer.from(preview.body).toString("latin1")).toBe("%PDF-1.7 preview");
      expect(renderer.calls).toHaveLength(1);
      const call = renderer.calls[0]!;
      expect(call.flags).toBe(PhisBillingRenderInputFlag.Preview);
      expect(call.document).toMatchObject({ number: null, kind: "invoice", paymentState: { state: "open", openMinor: "3600" } });
      // The payment part exactly as the issuer gave it: nothing from a number series added to it.
      expect(call.document.content.payment).toEqual(payment);
      expect(JSON.stringify(call.document)).not.toMatch(/DUN-/u);
      expect(Object.keys(call.texts)).toEqual(Object.keys(TEXTS));
      expect({ counters: await counters(), documents: await count("billing_documents"), events: await count("addon_event_outbox"), mails: await count("notification_outbox") })
        .toEqual(before);
    });

    it("is checked as issue is: a series the issuer may not number from is refused", async () => {
      const { idempotencyKey: _key, file: _file, ...input } = issueInput({ series: "reminders" });
      expect(await refusal(previewPhisBillingDocument(actor(), input, rules, { ...fakeRenderer(PhisBillingRendererFlag.Preview), readBranding }))).toBe("forbidden");
      expect(await refusal(previewPhisBillingDocument(actor(), { ...input, series: "invoice", idempotencyKey: "x" } as typeof input, rules,
        { ...fakeRenderer(PhisBillingRendererFlag.Preview), readBranding }))).toBe("invalid_input");
    });
  });

  describe("an owner named by subject", () => {
    it("is an enabled member of this Site only", async () => {
      const pool = await requirePhiTestDatabase();
      expect(await findEnabledMemberOfEntitlementSubject(pool, site.id, subject)).toBe(userId);
      expect(await findEnabledMemberOfEntitlementSubject(pool, site.id, "sub_000000000000000000000000")).toBeNull();
      expect(await findEnabledMemberOfEntitlementSubject(pool, 32_767, subject)).toBeNull();
      await pool.query("UPDATE phis.user_site_memberships SET user_site_flags = user_site_flags | 1 WHERE user_id = $1 AND site_id = $2", [userId, site.id]);
      expect(await findEnabledMemberOfEntitlementSubject(pool, site.id, subject)).toBeNull();
      await pool.query("UPDATE phis.user_site_memberships SET user_site_flags = user_site_flags & ~1 WHERE user_id = $1 AND site_id = $2", [userId, site.id]);
    });
  });
});
