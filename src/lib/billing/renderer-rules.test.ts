import { describe, expect, it } from "vitest";
import { PHIS_BILLING_RENDER_LOGO_MAX_BYTES, PHIS_BILLING_RENDER_MAX_BYTES, PhisBillingRendererFlag } from "@phis/contracts/billing-renderer";

import {
  groupPhisBillingRendererTexts, phisBillingRenderLogoGap, phisBillingRendererGap, phisBillingRendererTextsContext, phisBillingRenderTextsLocale,
  readPhisBillingAccentColor, readPhisBillingRenderResult, readPhisBillingThemeBranding, validatePhisBillingRendererProbe,
} from "./renderer-rules.ts";

const pdf = (size = 32) => { const bytes = new Uint8Array(size); bytes.set(Buffer.from("%PDF-1.7")); return bytes; };
const content = (locale: string, scheme: "swiss-qr-bill" | "epc-qr" | null = null) => ({
  locale, payment: scheme === null ? null : { dueAt: "2026-07-01T00:00:00.000Z", reference: null, referenceType: "none" as const, iban: null, bic: null,
    paymentCode: { scheme, payload: "x" }, payRoute: null },
});

const texts = { "title.invoice": "Invoice", "payBy": "Please pay %1 by %2.", "taxRate": "VAT", "tax": "VAT" };

describe("a billing renderer's probe", () => {
  it("is recorded with application/pdf, its known bits and its words; a list of locales is not part of it", () => {
    expect(validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: PhisBillingRendererFlag.SwissQrBill | PhisBillingRendererFlag.PdfA, texts }))
      .toEqual({ formats: ["application/pdf"], flags: 5, texts });
    expect(validatePhisBillingRendererProbe({ formats: ["application/pdf"], locales: ["de"], flags: 0, texts }))
      .toEqual({ formats: ["application/pdf"], flags: 0, texts });
  });

  it("is refused without PDF or with a bit Core does not know", () => {
    expect(() => validatePhisBillingRendererProbe({ formats: [], flags: 0, texts })).toThrow(/application\/pdf/u);
    expect(() => validatePhisBillingRendererProbe({ formats: ["application/pdf", "text/html"], flags: 0, texts })).toThrow(/application\/pdf/u);
    expect(() => validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 16, texts })).toThrow(/flags/u);
    expect(() => validatePhisBillingRendererProbe(null)).toThrow();
  });

  it("is refused without words, or with words the translation store could not keep", () => {
    const probe = (words: unknown) => () => validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 0, texts: words });
    expect(probe(undefined)).toThrow(/declares no texts/u);
    expect(probe({})).toThrow(/1 to 200 texts/u);
    expect(probe(Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`k${index}`, `Word ${index}`])))).toThrow(/1 to 200 texts/u);
    expect(probe({ "1st": "Word" })).toThrow(/text key/u);
    expect(probe({ "title invoice": "Word" })).toThrow(/text key/u);
    expect(probe({ ["k".repeat(65)]: "Word" })).toThrow(/text key/u);
    expect(probe({ total: "" })).toThrow(/total is not one line/u);
    expect(probe({ total: " Total" })).toThrow(/total is not one line/u);
    expect(probe({ total: "Total\nsum" })).toThrow(/total is not one line/u);
    expect(probe({ total: 7 })).toThrow(/total is not one line/u);
    expect(probe({ total: "x".repeat(1001) })).toThrow(/total is not one line/u);
    // Two different words opening with the same 50 characters are one key of the store; the same word twice is one word.
    const opening = "The seller is not registered for VAT in this country";
    expect(probe({ a: `${opening}; no VAT.`, b: `${opening}; none charged.` })).toThrow(/same 50 characters/u);
    expect(probe({ a: `${opening}; no VAT.`, b: `${opening}; no VAT.` })).not.toThrow();
  });

  it("is recorded with the context qualifiers of its keys, each naming a key of its texts", () => {
    const qualified = { "taxId.ch": "VAT no.", "taxId.de": "VAT ID", "tax.ch": "VAT", "tax.de": "VAT", "tax": "VAT" };
    const contexts = { "taxId.ch": "Switzerland, Liechtenstein", "tax.ch": "Switzerland, Liechtenstein", "taxId.de": "Germany", "tax.de": "Germany" };
    expect(validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 0, texts: qualified, contexts }))
      .toEqual({ formats: ["application/pdf"], flags: 0, texts: qualified, contexts });
    // An empty map qualifies nothing and is not recorded.
    expect(validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 0, texts, contexts: {} })).toEqual({ formats: ["application/pdf"], flags: 0, texts });
    const probe = (value: unknown) => () => validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 0, texts: qualified, contexts: value });
    expect(probe(["Germany"])).toThrow(/qualifier by key/u);
    expect(probe({ "taxId.at": "Austria" })).toThrow(/not a key of its texts/u);
    expect(probe({ "taxId.de": "" })).toThrow(/context of taxId\.de/u);
    expect(probe({ "taxId.de": "Germany:" })).toThrow(/context of taxId\.de/u);
    expect(probe({ "taxId.de": "x".repeat(33) })).toThrow(/at most 32/u);
  });

  it("keeps two words opening alike apart where their contexts differ, and refuses them within one", () => {
    const opening = "The seller is not registered for VAT in this country";
    const probe = (contexts: Record<string, string>) => () => validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 0,
      texts: { a: `${opening}; no VAT.`, b: `${opening}; none charged.` }, contexts });
    expect(probe({ a: "Germany" })).not.toThrow();
    expect(probe({ a: "Germany", b: "Austria" })).not.toThrow();
    expect(probe({ a: "Germany", b: "Germany" })).toThrow(/same 50 characters in one context/u);
  });
});

describe("what a recorded probe covers", () => {
  const probe = { formats: ["application/pdf" as const], flags: PhisBillingRendererFlag.SwissQrBill, texts };

  it("covers every locale: the words are the Site's to translate", () => {
    expect(phisBillingRendererGap(probe, content("de-CH"))).toBeNull();
    expect(phisBillingRendererGap(probe, content("ja"))).toBeNull();
  });

  it("covers a payment code only where its bit is set", () => {
    expect(phisBillingRendererGap(probe, content("de-CH", "swiss-qr-bill"))).toBeNull();
    expect(phisBillingRendererGap(probe, content("de-CH", "epc-qr"))).toMatch(/EPC/u);
    expect(phisBillingRendererGap({ ...probe, flags: 0 }, content("de-CH", "swiss-qr-bill"))).toMatch(/Swiss QR bill/u);
  });
});

describe("the words of a document", () => {
  it("are kept under the renderer Add-on's name, as translations:v1 keeps an Add-on's words", () => {
    expect(phisBillingRendererTextsContext("@phis/billing-pdf")).toBe("@phis/billing-pdf: billing document");
    expect(phisBillingRendererTextsContext("@phis/billing-pdf", "billing document, Germany")).toBe("@phis/billing-pdf: billing document, Germany");
  });

  it("are grouped by their context, each word once with the keys that print it", () => {
    const groups = groupPhisBillingRendererTexts({
      texts: { "title.invoice": "Invoice", "tax": "VAT", "taxRate": "VAT", "tax.ch": "VAT", "taxRate.ch": "VAT", "taxId.ch": "VAT no." },
      contexts: { "tax.ch": "Switzerland", "taxRate.ch": "Switzerland", "taxId.ch": "Switzerland" },
    });
    expect(groups.map(group => ({ context: group.context, words: group.words, keys: Object.fromEntries(group.keys) }))).toEqual([
      { context: "billing document", words: ["Invoice", "VAT"], keys: { Invoice: ["title.invoice"], VAT: ["tax", "taxRate"] } },
      { context: "billing document, Switzerland", words: ["VAT", "VAT no."], keys: { "VAT": ["tax.ch", "taxRate.ch"], "VAT no.": ["taxId.ch"] } },
    ]);
  });

  it("are read in the document's locale where the Site offers it, else in the Site's of the same language, else in the Site's default", () => {
    expect(phisBillingRenderTextsLocale("de-CH", ["en", "de-CH", "de"])).toBe("de-CH");
    expect(phisBillingRenderTextsLocale("de-CH", ["en", "de"])).toBe("de");
    expect(phisBillingRenderTextsLocale("de", ["en", "de-CH"])).toBe("de-CH");
    expect(phisBillingRenderTextsLocale("fr-CH", ["en", "de"])).toBe("en");
    expect(phisBillingRenderTextsLocale("pt-BR", ["en", "pt-PT"])).toBe("pt-PT");
    // As `resolveSiteLocale` matches: by language, so the script does not keep zh-Hant from zh-Hans.
    expect(phisBillingRenderTextsLocale("zh-Hant", ["en", "zh-Hans"])).toBe("zh-Hans");
    expect(phisBillingRenderTextsLocale("it", ["de", "en"])).toBe("de");
    expect(phisBillingRenderTextsLocale("tlh", ["en"])).toBeNull();
  });
});

describe("a rendering", () => {
  it("is taken as the PDF bytes it answered", () => {
    const body = pdf();
    expect(readPhisBillingRenderResult({ contentType: "application/pdf", body, pages: 2 })).toBe(body);
  });

  it("is refused for another type, no bytes, no PDF header, too many bytes or a page count that is none", () => {
    expect(() => readPhisBillingRenderResult({ contentType: "text/html", body: pdf() })).toThrow(/application\/pdf/u);
    expect(() => readPhisBillingRenderResult({ contentType: "application/pdf", body: new Uint8Array() })).toThrow(/no bytes/u);
    expect(() => readPhisBillingRenderResult({ contentType: "application/pdf", body: "%PDF-" })).toThrow(/no bytes/u);
    expect(() => readPhisBillingRenderResult({ contentType: "application/pdf", body: new Uint8Array(10) })).toThrow(/%PDF-/u);
    expect(() => readPhisBillingRenderResult({ contentType: "application/pdf", body: pdf(PHIS_BILLING_RENDER_MAX_BYTES + 1) })).toThrow(/more than/u);
    expect(() => readPhisBillingRenderResult({ contentType: "application/pdf", body: pdf(), pages: 0 })).toThrow(/pages/u);
  });
});

describe("the Site's branding", () => {
  it("takes a PNG, JPEG or SVG (Core rasterises it) logo within its bound, no other type, and a #rrggbb accent", () => {
    expect(phisBillingRenderLogoGap({ contentType: "image/png", bytes: 1200 })).toBeNull();
    expect(phisBillingRenderLogoGap({ contentType: "image/jpeg", bytes: PHIS_BILLING_RENDER_LOGO_MAX_BYTES })).toBeNull();
    expect(phisBillingRenderLogoGap({ contentType: "image/svg+xml", bytes: 1200 })).toBeNull();
    expect(phisBillingRenderLogoGap({ contentType: "image/webp", bytes: 1200 })).toMatch(/PNG, JPEG or SVG/u);
    expect(phisBillingRenderLogoGap({ contentType: "image/png", bytes: PHIS_BILLING_RENDER_LOGO_MAX_BYTES + 1 })).toMatch(/at most/u);
    expect(phisBillingRenderLogoGap({ contentType: "image/png", bytes: null })).toMatch(/at most/u);
    expect(readPhisBillingAccentColor(" #A1B2C3 ")).toBe("#a1b2c3");
    expect(() => readPhisBillingAccentColor("red")).toThrow(/#rrggbb/u);
  });
});

describe("the Site's Theme as a document's look", () => {
  const asset = (assetId: unknown) => ({ sourceKind: "asset", assetId });

  it("takes light mode's primary colour, else the Theme's, as #rrggbb in lower case", () => {
    expect(readPhisBillingThemeBranding({ palette: { seed: { colorPrimary: "#C35800" } } }).accentColor).toBe("#c35800");
    expect(readPhisBillingThemeBranding({ palette: { seed: { colorPrimary: "#C35800" }, modes: { light: { seed: { colorPrimary: "#0A7D5A" } }, dark: { seed: { colorPrimary: "#ffffff" } } } } })
      .accentColor).toBe("#0a7d5a");
    expect(readPhisBillingThemeBranding({ palette: { seed: { colorPrimary: "#A40" } } }).accentColor).toBe("#aa4400");
    expect(readPhisBillingThemeBranding({ palette: { modes: { dark: { seed: { colorPrimary: "#ffffff" } } } } }).accentColor).toBeNull();
    for (const color of ["red", "rgb(1, 2, 3)", "var(--primary)", "#12345", 7, null]) {
      expect(readPhisBillingThemeBranding({ palette: { seed: { colorPrimary: color } } }).accentColor).toBeNull();
    }
  });

  it("takes the brand logo for light backgrounds, else the dark one, only where it names an Asset", () => {
    expect(readPhisBillingThemeBranding({ brand: { logo: { light: asset(3), dark: asset(4) } } }).logoAssetId).toBe(3);
    expect(readPhisBillingThemeBranding({ brand: { logo: { dark: asset(4) } } }).logoAssetId).toBe(4);
    expect(readPhisBillingThemeBranding({ brand: { logo: { light: { sourceKind: "url", url: "https://example.test/logo.png" }, dark: asset(4) } } }).logoAssetId).toBe(4);
    expect(readPhisBillingThemeBranding({ brand: { logo: { light: asset("3") } } }).logoAssetId).toBeNull();
    expect(readPhisBillingThemeBranding({ brand: { logo: { light: asset(0) } } }).logoAssetId).toBeNull();
    expect(readPhisBillingThemeBranding({ brand: { wordmark: { parts: [{ text: "phis.dev" }] } } }).logoAssetId).toBeNull();
  });

  it("gives nothing for a Site without a Theme", () => {
    for (const theme of [null, undefined, {}, [], "theme"]) expect(readPhisBillingThemeBranding(theme)).toEqual({ accentColor: null, logoAssetId: null });
  });
});
