import { describe, expect, it } from "vitest";
import { PHIS_BILLING_RENDER_LOGO_MAX_BYTES, PHIS_BILLING_RENDER_MAX_BYTES, PhisBillingRendererFlag } from "@phis/contracts/billing-renderer";

import {
  phisBillingRenderLogoGap, phisBillingRendererGap, readPhisBillingAccentColor, readPhisBillingRenderResult, validatePhisBillingRendererProbe,
} from "./renderer-rules.ts";

const pdf = (size = 32) => { const bytes = new Uint8Array(size); bytes.set(Buffer.from("%PDF-1.7")); return bytes; };
const content = (locale: string, scheme: "swiss-qr-bill" | "epc-qr" | null = null) => ({
  locale, payment: scheme === null ? null : { dueAt: "2026-07-01T00:00:00.000Z", reference: null, referenceType: "none" as const, iban: null, bic: null,
    paymentCode: { scheme, payload: "x" }, payRoute: null },
});

describe("a billing renderer's probe", () => {
  it("is recorded with application/pdf, its locales and its known bits", () => {
    expect(validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: PhisBillingRendererFlag.SwissQrBill | PhisBillingRendererFlag.PdfA }))
      .toEqual({ formats: ["application/pdf"], flags: 5 });
    expect(validatePhisBillingRendererProbe({ formats: ["application/pdf"], locales: ["de", "de", "en-GB"], flags: 0 }))
      .toEqual({ formats: ["application/pdf"], locales: ["de", "en-GB"], flags: 0 });
  });

  it("is refused without PDF, with a bit Core does not know, or with locales that are no tags", () => {
    expect(() => validatePhisBillingRendererProbe({ formats: [], flags: 0 })).toThrow(/application\/pdf/u);
    expect(() => validatePhisBillingRendererProbe({ formats: ["application/pdf", "text/html"], flags: 0 })).toThrow(/application\/pdf/u);
    expect(() => validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 8 })).toThrow(/flags/u);
    expect(() => validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 0, locales: [] })).toThrow(/locales/u);
    expect(() => validatePhisBillingRendererProbe({ formats: ["application/pdf"], flags: 0, locales: ["de CH"] })).toThrow(/locales/u);
    expect(() => validatePhisBillingRendererProbe(null)).toThrow();
  });
});

describe("what a recorded probe covers", () => {
  const probe = { formats: ["application/pdf" as const], locales: ["de", "fr-CH"], flags: PhisBillingRendererFlag.SwissQrBill };

  it("covers a locale listed exactly or by its language, and every locale without a list", () => {
    expect(phisBillingRendererGap(probe, content("de-CH"))).toBeNull();
    expect(phisBillingRendererGap(probe, content("fr-CH"))).toBeNull();
    expect(phisBillingRendererGap(probe, content("fr-FR"))).toMatch(/fr-FR/u);
    expect(phisBillingRendererGap({ formats: ["application/pdf"], flags: 0 }, content("it-CH"))).toBeNull();
  });

  it("covers a payment code only where its bit is set", () => {
    expect(phisBillingRendererGap(probe, content("de-CH", "swiss-qr-bill"))).toBeNull();
    expect(phisBillingRendererGap(probe, content("de-CH", "epc-qr"))).toMatch(/EPC/u);
    expect(phisBillingRendererGap({ ...probe, flags: 0 }, content("de-CH", "swiss-qr-bill"))).toMatch(/Swiss QR bill/u);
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
