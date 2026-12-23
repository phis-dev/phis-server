import { createHash, randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PhisBillingDocumentIssueInput, PhisBillingDocumentKind } from "@phis/contracts/billing";
import { PhisBillingRendererFlag, type PhisBillingRenderInput, type PhisBillingRendererProbe, type PhisBillingRendererV1 } from "@phis/contracts/billing-renderer";

import {
  attachPhisBillingFile, createPhisBillingSeries, issuePhisBillingDocument, readPhisBillingDocumentFile, voidIncompletePhisBillingDocuments,
  voidPhisBillingDocument, type PhisBillingActor,
} from "@/lib/billing/documents";
import { readPhisBillingBranding, renderDuePhisBillingDocuments, type PhisBillingBrandingReader, type PhisBillingRendererResolver } from "@/lib/billing/render";
import { PhisBillingError } from "@/lib/billing/validation";
import { getPhisConfigSync } from "@/lib/config";
import { createPhisMediaStorageServiceForProfile } from "@/lib/media-storage";
import { getMediaStorageProfile } from "@/db/media-spaces";
import { resolvePhiSiteSourceLocale } from "@/lib/config-core";
import type { PhisTranslationUnitRequest, PhisTranslationUnitResult } from "@/lib/translation-unit";
import { allowPhisBillingSource, isPhisBillingNumberShared, readPhisBillingDocument, readPhisBillingRenderer, retryPhisBillingRenderTask, writePhisBillingRenderer } from "./billing.mts";
import { ensureEntitlementSubject } from "./entitlements.mts";
import { ensureSiteMessageId } from "./translations";
import { closePhiTestPool, createPhiTestAsset, createPhiTestSite, createPhiTestUser, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";
import { billingContent, billingPayment, swissQrPayload } from "../../test/billing-fixtures";

vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));
/** The Site's translation provider, as the store asks it: each test says what it answers; nothing reaches DeepL. */
const provider = vi.hoisted(() => ({
  answer: null as null | ((input: PhisTranslationUnitRequest) => PhisTranslationUnitResult),
  asked: [] as PhisTranslationUnitRequest[],
}));
vi.mock("@/lib/translation-unit", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/translation-unit")>(),
  requestPhisTranslationUnit: async (input: PhisTranslationUnitRequest): Promise<PhisTranslationUnitResult> => {
    provider.asked.push(input);
    return provider.answer?.(input) ?? { translations: input.msgs, succeeded: false, outcome: "unconfigured", detectedSourceLocales: [] };
  },
}));
const translating = (input: PhisTranslationUnitRequest): PhisTranslationUnitResult =>
  ({ translations: input.msgs.map(msg => `[${input.locale}] ${msg}`), succeeded: true, outcome: "translated", detectedSourceLocales: [] });
const failing = (input: PhisTranslationUnitRequest): PhisTranslationUnitResult =>
  ({ translations: input.msgs, succeeded: false, outcome: "failed", detectedSourceLocales: [] });
/** Runs once a rendered file is in the store and before Core records it: where an issuer's file can still win. */
const afterRenderedPut: { run: null | (() => Promise<void>) } = { run: null };
vi.mock("@/lib/billing/store.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/billing/store")>();
  return {
    ...original,
    putPhisBillingFile: vi.fn(async (input: Parameters<typeof original.putPhisBillingFile>[0]) => {
      const stored = await original.putPhisBillingFile(input);
      if (input.storageKey.endsWith(".rendered.pdf") && afterRenderedPut.run) { const run = afterRenderedPut.run; afterRenderedPut.run = null; await run(); }
      return stored;
    }),
  };
});

const ISSUER = "@pgtest/render-issuer";
const RENDERER = "@pgtest/render-renderer";
const PROVIDER_KEY = "@pgtest/render-renderer/pdf";
/** The renderer's words as its probe declares them, in English; `tax` and `taxRate` are one word. */
const TEXTS = { "title.invoice": "Invoice", "payBy": "Please pay %1 by %2.", "tax": "VAT", "taxRate": "VAT", "total": "Total" };
const WORDS_CONTEXT = `${RENDERER}: billing document`;
const ALL_KINDS: PhisBillingDocumentKind[] = ["invoice", "credit-note", "reminder", "receipt", "confirmation"];
const listeners = () => [ISSUER];
const rules = { declaredKinds: ALL_KINDS, mayIssueFor: () => false, payRoutes: [] };

/**
 * A renderer Add-on as Core reaches it: the resolver hands the job this fake for the selection, and the fake
 * records every input it is asked with. `fail` makes the next calls throw; `during` runs inside a call (an
 * issuer attaching its own file while the renderer works).
 */
function fakeRenderer(words: Pick<PhisBillingRendererProbe, "texts" | "contexts"> = { texts: TEXTS }) {
  const calls: PhisBillingRenderInput[] = [];
  const state = { fail: 0, during: null as null | ((input: PhisBillingRenderInput) => Promise<void>) };
  const renderer: PhisBillingRendererV1 = {
    probe: async () => ({ formats: ["application/pdf"], flags: PhisBillingRendererFlag.SwissQrBill, ...words }),
    render: async (input) => {
      calls.push(input);
      if (state.fail > 0) { state.fail -= 1; throw new Error("The template engine is down."); }
      if (state.during) await state.during(input);
      return { contentType: "application/pdf", body: new Uint8Array(Buffer.from(`%PDF-1.7 ${input.document.number}`)), pages: 1 };
    },
  };
  const resolveRenderer: PhisBillingRendererResolver = async (selection) => {
    expect(selection.providerKey).toBe(PROVIDER_KEY);
    return { addonId: RENDERER, renderer, sourceLocale: "en" };
  };
  return { calls, state, resolveRenderer };
}

const readBranding: PhisBillingBrandingReader = async (selection) => ({ logo: null, accentColor: selection.accentColor });

const stream = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
const text = async (body: ReadableStream<Uint8Array>) => Buffer.from(await new Response(body).arrayBuffer()).toString("latin1");

describe("billing:v1 documents Core renders through the Site's billing renderer", () => {
  let site: PhiTestSite;
  let subject: string;
  let buyer: number;
  const actor = (): PhisBillingActor => ({ siteId: site.id, addonId: ISSUER, actorUserId: null, billingStaff: async () => false, listeners });
  const issueInput = (overrides: Partial<PhisBillingDocumentIssueInput> = {}): PhisBillingDocumentIssueInput => ({
    kind: "invoice", series: "invoice", idempotencyKey: randomUUID(), label: "PhiVoice AI Pro, yearly", subject, reference: "R100",
    issuedAt: "2026-06-01T10:00:00Z", issuer: { kind: "merchant", name: "Phisys AG", taxId: "CHE-123.456.789 MWST" },
    content: billingContent({
      lines: [{ description: "Line", quantity: "1", unit: null, unitMinor: "3600", lineMinor: "3600", taxRate: null, taxCategory: "general", servicePeriod: null }],
      totals: { net: { currency: "CHF", minor: "3600" }, taxes: [], total: { currency: "CHF", minor: "3600" } }, payment: billingPayment(),
    }) as PhisBillingDocumentIssueInput["content"],
    file: "render", ...overrides,
  });
  const issue = (overrides: Partial<PhisBillingDocumentIssueInput> = {}) => issuePhisBillingDocument(actor(), issueInput(overrides), rules);
  const run = (renderer: ReturnType<typeof fakeRenderer>, documentId: string) =>
    renderDuePhisBillingDocuments({ signal: AbortSignal.timeout(15_000), resolveRenderer: renderer.resolveRenderer, readBranding, listeners, documentId });
  const read = async (id: string) => (await readPhisBillingDocument(await requirePhiTestDatabase(), site.id, id))!;
  const refusal = async (work: Promise<unknown>) => { try { await work; } catch (error) { return error instanceof PhisBillingError ? error.code : String(error); } return "accepted"; };
  const select = async (flags: number = PhisBillingRendererFlag.SwissQrBill) => writePhisBillingRenderer(await requirePhiTestDatabase(), {
    siteId: site.id, providerAddonId: RENDERER, providerKey: PROVIDER_KEY, logoAssetId: null, accentColor: "#0a7d5a",
    probe: { formats: ["application/pdf"], flags, texts: TEXTS },
  });
  /** A translator's text for one of the renderer's words, as Editor > Translations keeps it. */
  const translate = async (word: string, locale: string, translation: string, context = WORDS_CONTEXT) => {
    const msgId = await ensureSiteMessageId(site.id, word, context);
    await (await requirePhiTestDatabase()).query(`INSERT INTO phis.tr_site_lang (msg_id, locale, translation) VALUES ($1, $2, $3)
      ON CONFLICT (msg_id, locale) DO UPDATE SET translation = EXCLUDED.translation`, [msgId, locale, translation]);
  };
  const offer = async (locales: string[]) => (await requirePhiTestDatabase())
    .query("UPDATE phis.sites SET default_locale = 'en', available_locales = $2 WHERE id = $1", [site.id, locales]);
  /** Content paid by a Swiss QR bill: what a renderer prints only where its probe set `SwissQrBill`. */
  const qrBill = () => ({ ...issueInput().content, payment: { ...billingPayment({ iban: "CH4431999123000889012", referenceType: "qr-reference",
    reference: "21 00000 00003 13947 14300 09017" }), paymentCode: { scheme: "swiss-qr-bill", payload: swissQrPayload() } } }) as PhisBillingDocumentIssueInput["content"];

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("render");
    await pool.query("UPDATE phis.sites SET time_zone = 'Europe/Zurich' WHERE id = $1", [site.id]);
    for (const addon of [ISSUER, RENDERER]) {
      await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
        VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);
      await pool.query(`INSERT INTO phis.site_server_addons (site_id, addon_id, flags, configuration_status) VALUES ($1, $2, 1, 'ready')`, [site.id, addon]);
    }
    await allowPhisBillingSource(pool, site.id, ISSUER, ALL_KINDS);
    buyer = await createPhiTestUser(site);
    subject = await ensureEntitlementSubject(pool, site.id, buyer);
    await createPhisBillingSeries(site.id, { key: "invoice", label: "Invoices", template: "RND-{YYYY}-{xxxx}", reset: "yearly",
      kinds: ["invoice", "credit-note", "reminder"], sources: [ISSUER] }, [ISSUER]);
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    // Fixture-only teardown; a document is otherwise removed by its retention only.
    await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1 AND corrects_id IS NOT NULL", [site.id]);
    await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.billing_renderers WHERE site_id = $1", [site.id]);
    await pool.query("DELETE FROM phis.addon_event_outbox WHERE site_id = $1", [site.id]);
    const root = getPhisConfigSync().media?.local?.rootDir?.trim();
    if (root && path.isAbsolute(root)) {
      await rm(path.join(root, "sites", site.key, "billing"), { recursive: true, force: true });
    }
    await dropPhiTestSites();
    for (const addon of [ISSUER, RENDERER]) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await closePhiTestPool();
  });

  it("refuses render without a selected renderer, or for a payment code its probe does not print, before a number is taken", async () => {
    expect(await refusal(issue())).toBe("invalid_state");
    await select(0);
    expect(await refusal(issue({ content: qrBill() }))).toBe("invalid_state");
    await select();
    // The refusals took no number: the first document issued is the series' first.
    const first = await issue();
    expect(first.number).toBe("RND-2026-0001");
    expect(first.rendering).toMatchObject({ state: "pending", renderer: null, attempts: 0, error: null });
  });

  it("renders once per document: the PDF stored as its file, available, the rendering recorded", async () => {
    const renderer = fakeRenderer();
    const invoice = await issue({ content: qrBill() });
    expect((await read(invoice.id)).record).toMatchObject({ status: "pending", rendering: { state: "pending", attempts: 0 } });
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 1, rendered: 1, siteIds: [site.id] });
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 0, rendered: 0 });
    expect(renderer.calls).toHaveLength(1);
    const input = renderer.calls[0]!;
    expect(input).toMatchObject({ locale: "de-CH", timeZone: "Europe/Zurich", branding: { logo: null, accentColor: "#0a7d5a" } });
    expect(Object.keys(input.texts).sort()).toEqual(Object.keys(TEXTS).sort());
    expect(input.document).toMatchObject({ id: invoice.id, kind: "invoice", number: invoice.number, issuedAt: invoice.issuedAt, reference: "R100",
      total: { currency: "CHF", minor: "3600" }, corrects: null, content: { buyer: { name: "Ada Muster" }, payment: { paymentCode: { scheme: "swiss-qr-bill", payload: swissQrPayload() } } } });
    const stored = await read(invoice.id);
    expect(stored.record).toMatchObject({ status: "available", version: invoice.version + 1,
      rendering: { state: "rendered", renderer: RENDERER, attempts: 1, error: null, nextAttemptAt: null } });
    // Core's own folder, a folder per year of the issue, the file named by the document's number.
    expect(stored.storageKey).toBe(`sites/${site.key}/billing/2026/${invoice.number!.toLowerCase()}.rendered.pdf`);
    const expected = `%PDF-1.7 ${invoice.number}`;
    expect(stored.record.file).toEqual({ contentType: "application/pdf", byteSize: expected.length, sha256: createHash("sha256").update(expected).digest("hex") });
    const file = await readPhisBillingDocumentFile(actor(), invoice.id);
    expect(await text(file!.body)).toBe(expected);
    const pool = await requirePhiTestDatabase();
    const events = await pool.query("SELECT payload FROM phis.addon_event_outbox WHERE site_id = $1 AND addon_id = $2 AND payload->>'documentId' = $3 ORDER BY id",
      [site.id, ISSUER, invoice.id]);
    expect(events.rows.map(row => row.payload.version)).toEqual([1, 2]);
  });

  it("tells the renderer the payment state when it is asked: open, paid at issue, partly paid and the open amount", async () => {
    const renderer = fakeRenderer();
    const settlement = (minor: string) => ({ at: "2026-06-01T10:00:00Z", minor, method: "transfer" as const, paymentId: null, reference: "paid at issue", recordedBy: null });
    const open = await issue();
    await run(renderer, open.id);
    expect(renderer.calls.at(-1)!.document.paymentState).toEqual({ state: "open", at: open.issuedAt, openMinor: "3600" });
    // Paid at issue: the settlement is in the issue's transaction, so the first render already prints it as paid.
    const paid = await issue({ settlement: settlement("3600") });
    expect(paid.paymentState).toMatchObject({ state: "paid", paidMinor: "3600" });
    expect(paid.settlements).toHaveLength(1);
    await run(renderer, paid.id);
    expect(renderer.calls.at(-1)!.document.paymentState).toEqual({ state: "paid", at: "2026-06-01T10:00:00.000Z", openMinor: "0" });
    const part = await issue({ settlement: settlement("1000") });
    await run(renderer, part.id);
    expect(renderer.calls.at(-1)!.document.paymentState).toEqual({ state: "partially-paid", at: "2026-06-01T10:00:00.000Z", openMinor: "2600" });
    // The same key answers the same document; a settlement above the total, or on a document without a state, is refused.
    const key = randomUUID();
    const first = await issue({ idempotencyKey: key, settlement: settlement("3600") });
    expect((await issue({ idempotencyKey: key, settlement: settlement("3600") })).id).toBe(first.id);
    expect(await refusal(issue({ idempotencyKey: key, settlement: settlement("3000") }))).toBe("idempotency_conflict");
    expect(await refusal(issue({ settlement: settlement("3601") }))).toBe("invalid_input");
    expect(await refusal(issue({ settlement: { ...settlement("100"), method: "payment" } }))).toBe("invalid_input");
  });

  it("hands a credit note the invoice it corrects, as printed, and both the buyer's customer number", async () => {
    const renderer = fakeRenderer();
    const pool = await requirePhiTestDatabase();
    const customers = await createPhisBillingSeries(site.id, { key: "customer", label: "Customer numbers", template: "PGR-{xxxxx}", reset: "none" }, []);
    const invoice = await issue().finally(() => pool.query("UPDATE phis.billing_number_series SET flags = flags | 1, closed_at = NOW() WHERE id = $1", [customers.id]));
    await run(renderer, invoice.id);
    const customerNumber = "PGR-00001";
    expect(renderer.calls[0]!.document.customerNumber).toBe(customerNumber);
    const credit = await issue({ kind: "credit-note", correctsId: invoice.id, content: billingContent({
      lines: [{ description: "Refund", quantity: "1", unit: null, unitMinor: "3600", lineMinor: "3600", taxRate: null, taxCategory: "general", servicePeriod: null }],
      totals: { net: { currency: "CHF", minor: "3600" }, taxes: [], total: { currency: "CHF", minor: "3600" } },
    }) as PhisBillingDocumentIssueInput["content"] });
    await run(renderer, credit.id);
    expect(renderer.calls[1]!.document).toMatchObject({ kind: "credit-note", customerNumber, corrects: { kind: "invoice", number: invoice.number, issuedAt: invoice.issuedAt } });
  });

  it("keeps a failed rendering pending with its reason, never voids it for waiting, and renders when asked again", async () => {
    const renderer = fakeRenderer();
    renderer.state.fail = 1;
    const invoice = await issue();
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 1, rendered: 0, waiting: 1 });
    const waiting = (await read(invoice.id)).record;
    expect(waiting).toMatchObject({ status: "pending", file: null, rendering: { state: "pending", attempts: 1, error: "The template engine is down." } });
    expect(Date.parse(waiting.rendering!.nextAttemptAt!)).toBeGreaterThan(Date.now() + 4 * 60_000);
    // Not due yet: the run leaves it alone.
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 0 });
    // A day later it is still not voided for waiting; an issuer's own `follows` document of the same age is.
    const pool = await requirePhiTestDatabase();
    const follows = await issue({ file: "follows" });
    await pool.query("UPDATE phis.billing_documents SET created_at = NOW() - INTERVAL '25 hours' WHERE id = ANY($1::uuid[])", [[invoice.id, follows.id]]);
    await voidIncompletePhisBillingDocuments(listeners);
    expect((await read(invoice.id)).record.status).toBe("pending");
    expect((await read(follows.id)).record.status).toBe("voided");
    expect(await retryPhisBillingRenderTask(pool, site.id, invoice.id)).toBe(true);
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 1, rendered: 1 });
    expect(renderer.calls).toHaveLength(2);
    expect((await read(invoice.id)).record).toMatchObject({ status: "available", rendering: { state: "rendered", attempts: 2, error: null } });
    expect(await retryPhisBillingRenderTask(pool, site.id, invoice.id)).toBe(false);
  });

  it("lets the issuer's own file win: attached first, Core renders nothing", async () => {
    const renderer = fakeRenderer();
    const invoice = await issue();
    const own = new Uint8Array(Buffer.from("%PDF-1.4 own"));
    const attached = await attachPhisBillingFile(actor(), { documentId: invoice.id, contentType: "application/pdf", byteSize: own.byteLength,
      sha256: createHash("sha256").update(own).digest("hex"), body: stream(own) });
    expect(attached).toMatchObject({ status: "available", rendering: { state: "skipped", nextAttemptAt: null } });
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 0 });
    expect(renderer.calls).toHaveLength(0);
    expect(await text((await readPhisBillingDocumentFile(actor(), invoice.id))!.body)).toBe("%PDF-1.4 own");
  });

  it("lets the issuer's own file win while the renderer works, and removes what was rendered", async () => {
    const renderer = fakeRenderer();
    const invoice = await issue();
    const own = new Uint8Array(Buffer.from("%PDF-1.4 raced"));
    renderer.state.during = async () => {
      await attachPhisBillingFile(actor(), { documentId: invoice.id, contentType: "application/pdf", byteSize: own.byteLength,
        sha256: createHash("sha256").update(own).digest("hex"), body: stream(own) });
    };
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 1, rendered: 0, skipped: 1 });
    expect(renderer.calls).toHaveLength(1);
    const stored = await read(invoice.id);
    expect(stored.record).toMatchObject({ status: "available", rendering: { state: "skipped" } });
    expect(stored.storageKey).toBe(`sites/${site.key}/billing/2026/${invoice.number!.toLowerCase()}.pdf`);
    expect(await text((await readPhisBillingDocumentFile(actor(), invoice.id))!.body)).toBe("%PDF-1.4 raced");
    const root = getPhisConfigSync().media?.local?.rootDir?.trim();
    if (root && path.isAbsolute(root)) {
      const year = path.join(root, "sites", site.key, "billing", "2026");
      expect((await readdir(year)).filter(entry => entry.startsWith(invoice.number!.toLowerCase()) && !entry.endsWith(".meta.json")))
        .toEqual([`${invoice.number!.toLowerCase()}.pdf`]);
    }
  });

  it("removes a rendering already stored where the issuer's file was recorded first", async () => {
    const renderer = fakeRenderer();
    const invoice = await issue();
    const own = new Uint8Array(Buffer.from("%PDF-1.4 first"));
    const pool = await requirePhiTestDatabase();
    const usage = async () => (await pool.query<{ bytes: string; objects: number }>("SELECT bytes::text, objects FROM phis.billing_storage WHERE site_id = $1", [site.id])).rows[0];
    afterRenderedPut.run = async () => {
      await attachPhisBillingFile(actor(), { documentId: invoice.id, contentType: "application/pdf", byteSize: own.byteLength,
        sha256: createHash("sha256").update(own).digest("hex"), body: stream(own) });
    };
    const before = await usage();
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 1, rendered: 0, skipped: 1 });
    expect(afterRenderedPut.run).toBeNull();
    expect((await read(invoice.id)).record).toMatchObject({ status: "available", file: { byteSize: own.byteLength }, rendering: { state: "skipped" } });
    expect(await text((await readPhisBillingDocumentFile(actor(), invoice.id))!.body)).toBe("%PDF-1.4 first");
    // The store holds the issuer's file only: the rendering's object and its booking are given back.
    expect(await usage()).toEqual({ bytes: String(Number(before!.bytes) + own.byteLength), objects: before!.objects + 1 });
    const root = getPhisConfigSync().media?.local?.rootDir?.trim();
    if (root && path.isAbsolute(root)) {
      const year = path.join(root, "sites", site.key, "billing", "2026");
      expect((await readdir(year)).filter(entry => entry.startsWith(invoice.number!.toLowerCase()) && !entry.endsWith(".meta.json")))
        .toEqual([`${invoice.number!.toLowerCase()}.pdf`]);
    }
  });

  it("files a document under the year of its issue in the Site's time zone, and names it with its id where its number is shared", async () => {
    const renderer = fakeRenderer();
    // 23:30 UTC on New Year's Eve is 2027 in Zurich: the year folder is the Site's.
    const lateIssue = await issue({ issuedAt: "2026-12-31T23:30:00Z" });
    await run(renderer, lateIssue.id);
    expect((await read(lateIssue.id)).storageKey).toBe(`sites/${site.key}/billing/2027/${lateIssue.number!.toLowerCase()}.rendered.pdf`);

    // Another document of the Site carrying the same number, in any case: each file then carries its id too.
    const pool = await requirePhiTestDatabase();
    const first = await issue({ file: "follows" });
    const second = await issue({ file: "follows" });
    expect(await isPhisBillingNumberShared(pool, site.id, first.number!, first.id)).toBe(false);
    // Fixture only: an issuer's own number equal to the series' (`RND-...`), as two series or a Provider may print.
    await pool.query("UPDATE phis.billing_documents SET number = $3, series_id = NULL, series_year = NULL WHERE site_id = $1 AND id = $2", [site.id, second.id, first.number!.toLowerCase()]);
    expect(await isPhisBillingNumberShared(pool, site.id, first.number!, first.id)).toBe(true);
    const own = new Uint8Array(Buffer.from("%PDF-1.4 shared"));
    await attachPhisBillingFile(actor(), { documentId: first.id, contentType: "application/pdf", byteSize: own.byteLength,
      sha256: createHash("sha256").update(own).digest("hex"), body: stream(own) });
    expect((await read(first.id)).storageKey).toBe(`sites/${site.key}/billing/2026/${first.number!.toLowerCase()}_${first.id}.pdf`);
    expect(await text((await readPhisBillingDocumentFile(actor(), first.id))!.body)).toBe("%PDF-1.4 shared");
    await voidPhisBillingDocument(actor(), { documentId: second.id, reason: "fixture" });
  });

  it("skips the rendering of a document its issuer withdrew", async () => {
    const renderer = fakeRenderer();
    const invoice = await issue();
    const voided = await voidPhisBillingDocument(actor(), { documentId: invoice.id, reason: "wrong buyer" });
    expect(voided).toMatchObject({ status: "voided", rendering: { state: "skipped" } });
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 0 });
    expect(renderer.calls).toHaveLength(0);
  });

  it("waits with the reason shown where the Site's renderer was cleared after issue", async () => {
    const renderer = fakeRenderer();
    const invoice = await issue();
    const pool = await requirePhiTestDatabase();
    await pool.query("DELETE FROM phis.billing_renderers WHERE site_id = $1", [site.id]);
    expect(await run(renderer, invoice.id)).toMatchObject({ claimed: 1, waiting: 1 });
    expect(renderer.calls).toHaveLength(0);
    expect((await read(invoice.id)).record.rendering).toMatchObject({ state: "pending", attempts: 1, error: expect.stringMatching(/no billing renderer selected/u) });
    await select();
  });

  describe("the renderer's words, in the document's language from the Site's translation store", () => {
    beforeAll(async () => {
      // The words are English; the Site's own language is the installation's, which these tests take to be English too.
      expect(resolvePhiSiteSourceLocale(getPhisConfigSync(), site.key)).toBe("en");
      await offer(["en", "de-CH", "fr"]);
    });
    afterEach(() => { provider.answer = null; });

    it("hands the renderer a translator's word in de-CH, the provider's where none is held, and the declared one with no provider", async () => {
      await translate("Invoice", "de-CH", "Rechnung");
      provider.answer = null;
      const renderer = fakeRenderer();
      const invoice = await issue();
      expect(invoice.number).toBeTruthy();
      expect(await run(renderer, invoice.id)).toMatchObject({ rendered: 1 });
      // No provider: what nobody translated is printed as declared, and the rendering does not wait for it.
      expect(renderer.calls[0]!.texts).toEqual({ "title.invoice": "Rechnung", "payBy": "Please pay %1 by %2.", "tax": "VAT", "taxRate": "VAT", "total": "Total" });

      // Every word is recorded under the renderer's name, so a translator finds them under Editor > Translations.
      const pool = await requirePhiTestDatabase();
      const recorded = await pool.query<{ msg: string }>("SELECT msg FROM phis.tr_site_msg WHERE site_id = $1 AND ctx = $2", [site.id, WORDS_CONTEXT]);
      expect(recorded.rows.map(row => row.msg).sort()).toEqual(["Invoice", "Please pay %1 by %2.", "Total", "VAT"]);

      // A provider: it is asked once for what is missing, in the document's locale with the words' context, and its answers are kept.
      provider.answer = translating;
      provider.asked.length = 0;
      const second = await issue();
      await run(renderer, second.id);
      expect(renderer.calls[1]!.texts).toEqual({ "title.invoice": "Rechnung", "payBy": "[de-CH] Please pay %1 by %2.", "tax": "[de-CH] VAT",
        "taxRate": "[de-CH] VAT", "total": "[de-CH] Total" });
      expect(provider.asked).toHaveLength(1);
      expect(provider.asked[0]).toMatchObject({ locale: "de-CH", sourceLocale: "en", ctx: "@pgtest/render-renderer: billing document" });
      expect(provider.asked[0]!.msgs.sort()).toEqual(["Please pay %1 by %2.", "Total", "VAT"]);
      const kept = await pool.query<{ translation: string }>(`SELECT l.translation FROM phis.tr_site_lang l JOIN phis.tr_site_msg m ON m.id = l.msg_id
        WHERE m.site_id = $1 AND m.ctx = $2 AND l.locale = 'de-CH'`, [site.id, WORDS_CONTEXT]);
      expect(kept.rows.map(row => row.translation).sort()).toEqual(["Rechnung", "[de-CH] Please pay %1 by %2.", "[de-CH] Total", "[de-CH] VAT"]);
      provider.answer = null;
    });

    it("reads the Site's locale of the same language where the Site does not offer the document's, and the declared words in the renderer's language", async () => {
      await offer(["en", "de"]);
      await translate("Invoice", "de", "Rechnung (de)");
      const renderer = fakeRenderer();
      const invoice = await issue();
      await run(renderer, invoice.id);
      expect(renderer.calls[0]!.locale).toBe("de-CH");
      expect(renderer.calls[0]!.texts["title.invoice"]).toBe("Rechnung (de)");
      expect(renderer.calls[0]!.texts["total"]).toBe("Total");

      provider.answer = translating;
      const english = await issue({ content: { ...issueInput().content, locale: "en-GB" } });
      await run(renderer, english.id);
      expect(renderer.calls[1]!.texts).toEqual(TEXTS);
      provider.answer = null;
      await offer(["en", "de-CH", "fr"]);
    });

    it("prints in a language no list names: French from the provider", async () => {
      provider.answer = translating;
      const renderer = fakeRenderer();
      const invoice = await issue({ content: { ...issueInput().content, locale: "fr-CH" } });
      expect(await run(renderer, invoice.id)).toMatchObject({ rendered: 1 });
      expect(renderer.calls[0]!.texts["total"]).toBe("[fr] Total");
      provider.answer = null;
    });

    it("waits two attempts for a provider that failed, then prints the declared words rather than wait any longer", async () => {
      provider.answer = failing;
      // The Site's translation provider is asked only for a locale the Site offers; Italian is offered here.
      await offer(["en", "de-CH", "fr", "it"]);
      const renderer = fakeRenderer();
      const invoice = await issue({ content: { ...issueInput().content, locale: "it" } });
      const pool = await requirePhiTestDatabase();
      expect(await run(renderer, invoice.id)).toMatchObject({ rendered: 0, waiting: 1 });
      expect((await read(invoice.id)).record.rendering).toMatchObject({ state: "pending", attempts: 1, error: expect.stringMatching(/translation provider/u) });
      expect(await retryPhisBillingRenderTask(pool, site.id, invoice.id)).toBe(true);
      expect(await run(renderer, invoice.id)).toMatchObject({ rendered: 0, waiting: 1 });
      expect(renderer.calls).toHaveLength(0);
      expect(await retryPhisBillingRenderTask(pool, site.id, invoice.id)).toBe(true);
      expect(await run(renderer, invoice.id)).toMatchObject({ rendered: 1 });
      expect(renderer.calls[0]!.texts["title.invoice"]).toBe("Invoice");
      expect((await read(invoice.id)).record.rendering).toMatchObject({ state: "rendered", attempts: 3 });
      provider.answer = null;
      await offer(["en", "de-CH", "fr"]);
    });

    it("translates a qualified word in its own context: the same English word, another translation per jurisdiction", async () => {
      const words = {
        texts: { "title.invoice": "Invoice", "taxId.ch": "VAT no.", "taxId.de": "VAT ID", "tax.ch": "VAT", "tax.de": "VAT", "tax": "VAT" },
        contexts: { "taxId.ch": "Switzerland, Liechtenstein", "tax.ch": "Switzerland, Liechtenstein", "taxId.de": "Germany", "tax.de": "Germany" },
      };
      const swiss = `${WORDS_CONTEXT}, Switzerland, Liechtenstein`;
      const german = `${WORDS_CONTEXT}, Germany`;
      await translate("VAT no.", "de-CH", "MWST-Nr.", swiss);
      await translate("VAT", "de-CH", "MWST", swiss);
      await translate("VAT ID", "de-CH", "USt-IdNr.", german);
      await translate("VAT", "de-CH", "USt", german);
      await translate("VAT", "de-CH", "MwSt.");
      const renderer = fakeRenderer(words);
      const invoice = await issue();
      expect(await run(renderer, invoice.id)).toMatchObject({ rendered: 1 });
      expect(renderer.calls[0]!.texts).toEqual({ "title.invoice": "Rechnung", "taxId.ch": "MWST-Nr.", "taxId.de": "USt-IdNr.", "tax.ch": "MWST", "tax.de": "USt", "tax": "MwSt." });
      // Each word is recorded under its own context, so Editor > Translations lists "VAT" once per jurisdiction.
      const pool = await requirePhiTestDatabase();
      const recorded = await pool.query<{ ctx: string; msg: string }>("SELECT ctx, msg FROM phis.tr_site_msg WHERE site_id = $1 AND ctx LIKE $2 ORDER BY ctx, msg",
        [site.id, `${WORDS_CONTEXT}, %`]);
      expect(recorded.rows).toEqual([{ ctx: german, msg: "VAT" }, { ctx: german, msg: "VAT ID" }, { ctx: swiss, msg: "VAT" }, { ctx: swiss, msg: "VAT no." }]);
    });
  });

  describe("the branding, from the Site's Theme unless the operator overrides it", () => {
    /** A logo Asset of the Site with its bytes in the Site's storage. */
    const logoAsset = async (name: string, contentType: string, bytes: Uint8Array) => {
      const pool = await requirePhiTestDatabase();
      const storageKey = `sites/${site.key}/pgtest-${name}`;
      const id = await createPhiTestAsset(site, storageKey);
      await pool.query("UPDATE phis.media_assets SET content_type = $2, bytes = $3 WHERE id = $1", [id, contentType, bytes.byteLength]);
      const profile = (await getMediaStorageProfile(site.id, site.storageProfileId))!;
      await (await createPhisMediaStorageServiceForProfile(profile, site.key)).putObjectStream({ storageKey, body: stream(bytes), contentType });
      return id;
    };
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const svg = new Uint8Array(Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"60\" height=\"20\"><rect width=\"30\" height=\"20\" fill=\"#c35800\"/></svg>"));
    const scripted = new Uint8Array(Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"60\" height=\"20\"><script>1</script></svg>"));
    const isPng = (logo: { contentType: string; bytes: Uint8Array } | null) => logo?.contentType === "image/png" && Buffer.from(logo.bytes.subarray(1, 4)).toString() === "PNG";
    const theme = async (value: unknown) => (await requirePhiTestDatabase()).query("UPDATE phis.sites SET theme = $2::jsonb WHERE id = $1", [site.id, JSON.stringify(value)]);
    const selection = async (overrides: { logoAssetId?: number | null; accentColor?: string | null } = {}) => {
      const pool = await requirePhiTestDatabase();
      const current = (await readPhisBillingRenderer(pool, site.id))!;
      return { ...current, logoAssetId: null, accentColor: null, ...overrides };
    };

    afterAll(async () => { await theme({}); });

    it("takes the Theme's primary colour (light mode's first) and its brand logo for light backgrounds", async () => {
      const light = await logoAsset("logo-light.png", "image/png", png);
      const dark = await logoAsset("logo-dark.svg", "image/svg+xml", svg);
      await theme({ palette: { seed: { colorPrimary: "#C35800" }, modes: { light: { seed: { colorPrimary: "#A40" } } } },
        brand: { logo: { light: { sourceKind: "asset", assetId: light, url: "/api/site/media/x" }, dark: { sourceKind: "asset", assetId: dark } } } });
      expect(await readPhisBillingBranding(await selection(), site.key)).toEqual({ accentColor: "#aa4400", logo: { contentType: "image/png", bytes: png } });

      // Only the Theme's colour and only a dark logo: those are the ones.
      await theme({ palette: { seed: { colorPrimary: "#C35800" } }, brand: { logo: { dark: { sourceKind: "asset", assetId: light } } } });
      expect(await readPhisBillingBranding(await selection(), site.key)).toEqual({ accentColor: "#c35800", logo: { contentType: "image/png", bytes: png } });
    });

    it("rasterises an SVG brand logo to a PNG, hands none for one that cannot be or whose Asset is gone, and nothing where the Theme states none", async () => {
      const vector = await logoAsset("logo.svg", "image/svg+xml", svg);
      await theme({ palette: { seed: { colorPrimary: "#C35800" } }, brand: { logo: { light: { sourceKind: "asset", assetId: vector } } } });
      const branded = await readPhisBillingBranding(await selection(), site.key);
      expect(branded.accentColor).toBe("#c35800");
      expect(isPng(branded.logo)).toBe(true);
      const bad = await logoAsset("scripted.svg", "image/svg+xml", scripted);
      await theme({ palette: { seed: { colorPrimary: "#C35800" } }, brand: { logo: { light: { sourceKind: "asset", assetId: bad } } } });
      expect(await readPhisBillingBranding(await selection(), site.key)).toEqual({ accentColor: "#c35800", logo: null });
      await theme({ brand: { logo: { light: { sourceKind: "asset", assetId: 2_000_000_000 } } } });
      expect(await readPhisBillingBranding(await selection(), site.key)).toEqual({ accentColor: null, logo: null });
      // A colour the Theme leaves to its preset is not guessed.
      await theme({ preset: "phis-dev", palette: { seed: { colorPrimary: "var(--primary)" } } });
      expect(await readPhisBillingBranding(await selection(), site.key)).toEqual({ accentColor: null, logo: null });
    });

    it("lets the operator's accent and logo (an SVG too) win over the Theme, and refuses an override that is no logo it takes", async () => {
      const themed = await logoAsset("theme.png", "image/png", png);
      const chosen = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
      const override = await logoAsset("override.jpg", "image/jpeg", chosen);
      await theme({ palette: { seed: { colorPrimary: "#C35800" } }, brand: { logo: { light: { sourceKind: "asset", assetId: themed } } } });
      expect(await readPhisBillingBranding(await selection({ accentColor: "#0a7d5a", logoAssetId: override }), site.key))
        .toEqual({ accentColor: "#0a7d5a", logo: { contentType: "image/jpeg", bytes: chosen } });
      const vector = await logoAsset("override.svg", "image/svg+xml", svg);
      expect(isPng((await readPhisBillingBranding(await selection({ logoAssetId: vector }), site.key)).logo)).toBe(true);
      const bad = await logoAsset("override-scripted.svg", "image/svg+xml", scripted);
      await expect(readPhisBillingBranding(await selection({ logoAssetId: bad }), site.key)).rejects.toThrow(/outside itself/u);
      const other = await logoAsset("override.gif", "image/gif", png);
      await expect(readPhisBillingBranding(await selection({ logoAssetId: other }), site.key)).rejects.toThrow(/PNG, JPEG or SVG/u);
    });
  });
});
