import { describe, expect, it } from "vitest";
import { PHIS_BILLING_RENDER_LOGO_MAX_BYTES, PHIS_BILLING_RENDER_MAX_BYTES, PhisBillingRendererFlag } from "@phis/contracts/billing-renderer";

import {
  phisBillingRenderLogoGap, phisBillingRendererGap, phisBillingRendererTextsContext, phisBillingRenderTextsLocale, readPhisBillingAccentColor,
  readPhisBillingRenderResult, validatePhisBillingRendererProbe,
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
    expect(() => validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 8, texts })).toThrow(/flags/u);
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
  });

  it("are read in the document's locale where the Site offers it, else in the Site's of the same language, else in the document's own", () => {
    expect(phisBillingRenderTextsLocale("de-CH", ["en", "de-CH", "de"])).toBe("de-CH");
    expect(phisBillingRenderTextsLocale("de-CH", ["en", "de"])).toBe("de");
    expect(phisBillingRenderTextsLocale("de", ["en", "de-CH"])).toBe("de-CH");
    expect(phisBillingRenderTextsLocale("fr-CH", ["en", "de"])).toBe("fr-CH");
    expect(phisBillingRenderTextsLocale("pt-BR", ["en", "pt-PT"])).toBe("pt-PT");
    // A script is a language of its own: Traditional Chinese never reads Simplified.
    expect(phisBillingRenderTextsLocale("zh-Hant", ["en", "zh-Hans"])).toBe("zh-Hant");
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
  it("takes a PNG, JPEG or SVG logo within its bound, and a #rrggbb accent", () => {
    expect(phisBillingRenderLogoGap({ contentType: "image/svg+xml", bytes: 1200 })).toBeNull();
    expect(phisBillingRenderLogoGap({ contentType: "image/webp", bytes: 1200 })).toMatch(/PNG, JPEG or SVG/u);
    expect(phisBillingRenderLogoGap({ contentType: "image/png", bytes: PHIS_BILLING_RENDER_LOGO_MAX_BYTES + 1 })).toMatch(/at most/u);
    expect(phisBillingRenderLogoGap({ contentType: "image/png", bytes: null })).toMatch(/at most/u);
    expect(readPhisBillingAccentColor(" #A1B2C3 ")).toBe("#a1b2c3");
    expect(() => readPhisBillingAccentColor("red")).toThrow(/#rrggbb/u);
  });
});
