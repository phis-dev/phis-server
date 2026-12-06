import type { PhisBillingDocumentContent } from "@phis/contracts/billing";
import {
  PHIS_BILLING_RENDER_LOGO_MAX_BYTES, PHIS_BILLING_RENDER_MAX_BYTES, PhisBillingRendererFlag, type PhisBillingRendererProbe,
} from "@phis/contracts/billing-renderer";

/**
 * The rules of the billing renderer (`@phis/server/service/billing-renderer`; PAYMENTS.md, billing documents):
 * what a probe must say, what a recorded probe covers, and what Core takes as a rendering. Pure, so the CLI
 * that selects a renderer and the job that asks it judge alike.
 */

/** Core's deadline for a renderer's probe and for one rendering. */
export const PHIS_BILLING_RENDERER_PROBE_TIMEOUT_MS = 15_000;
export const PHIS_BILLING_RENDER_TIMEOUT_MS = 60_000;

const KNOWN_FLAGS = Object.values(PhisBillingRendererFlag).reduce((mask, bit) => mask | bit, 0);
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/u;

/** A renderer's probe as Core records it; throws with the reason where it does not hold the contract. */
export function validatePhisBillingRendererProbe(value: unknown): PhisBillingRendererProbe {
  const probe = value as Partial<PhisBillingRendererProbe> | null;
  if (!probe || typeof probe !== "object") throw new Error("The renderer answered no probe.");
  if (!Array.isArray(probe.formats) || !probe.formats.includes("application/pdf") || probe.formats.some(format => format !== "application/pdf")) {
    throw new Error("The renderer's probe does not list application/pdf, the one format Core asks for.");
  }
  if (!Number.isInteger(probe.flags) || (probe.flags! & ~KNOWN_FLAGS) !== 0 || probe.flags! < 0) throw new Error("The renderer's probe flags are not PhisBillingRendererFlag bits.");
  if (probe.locales !== undefined && (!Array.isArray(probe.locales) || probe.locales.length === 0 || probe.locales.length > 200
    || probe.locales.some(locale => typeof locale !== "string" || !LOCALE.test(locale)))) {
    throw new Error("The renderer's probe locales are a list of BCP 47 tags, or absent for every locale.");
  }
  return { formats: ["application/pdf"], ...(probe.locales === undefined ? {} : { locales: [...new Set(probe.locales)] }), flags: probe.flags! };
}

/**
 * Why a recorded probe does not cover a document's content, in an operator's words; `null` where it does:
 * the locale listed exactly or by its language (`de` covers `de-CH`), and a printed payment code only where
 * its bit is set.
 */
export function phisBillingRendererGap(probe: PhisBillingRendererProbe, content: Pick<PhisBillingDocumentContent, "locale" | "payment">): string | null {
  if (probe.locales) {
    const wanted = content.locale.toLowerCase();
    const language = wanted.split("-")[0];
    if (!probe.locales.some(locale => locale.toLowerCase() === wanted || locale.toLowerCase() === language)) {
      return `The Site's billing renderer does not print locale ${content.locale}.`;
    }
  }
  const scheme = content.payment?.paymentCode?.scheme ?? null;
  if (scheme === "swiss-qr-bill" && (probe.flags & PhisBillingRendererFlag.SwissQrBill) === 0) return "The Site's billing renderer does not print a Swiss QR bill.";
  if (scheme === "epc-qr" && (probe.flags & PhisBillingRendererFlag.EpcQr) === 0) return "The Site's billing renderer does not print an EPC QR code.";
  return null;
}

/** The bytes of a rendering Core stores; throws with the reason where the answer does not hold the contract. */
export function readPhisBillingRenderResult(value: unknown): Uint8Array {
  const result = value as { contentType?: unknown; body?: unknown; pages?: unknown } | null;
  if (!result || typeof result !== "object" || result.contentType !== "application/pdf") throw new Error("The renderer answered no application/pdf.");
  if (!(result.body instanceof Uint8Array) || result.body.byteLength === 0) throw new Error("The renderer answered no bytes.");
  if (result.body.byteLength > PHIS_BILLING_RENDER_MAX_BYTES) throw new Error(`The renderer answered more than ${PHIS_BILLING_RENDER_MAX_BYTES} bytes.`);
  if (Buffer.from(result.body.subarray(0, 5)).toString("latin1") !== "%PDF-") throw new Error("The renderer's answer is not a PDF (no %PDF- header).");
  if (result.pages !== undefined && (!Number.isInteger(result.pages) || (result.pages as number) < 1)) throw new Error("The renderer's pages is not a positive whole number.");
  return result.body;
}

/** The logo types and size a renderer is handed (`PhisBillingRenderBranding.logo`). */
export const PHIS_BILLING_RENDER_LOGO_TYPES = ["image/png", "image/jpeg", "image/svg+xml"] as const;
export type PhisBillingRenderLogoType = (typeof PHIS_BILLING_RENDER_LOGO_TYPES)[number];

/** Whether a Media Asset may be the Site's billing logo; the reason where it may not. */
export function phisBillingRenderLogoGap(asset: { contentType: string; bytes: number | null }): string | null {
  if (!PHIS_BILLING_RENDER_LOGO_TYPES.includes(asset.contentType as PhisBillingRenderLogoType)) return "The logo is a PNG, JPEG or SVG Asset.";
  if (asset.bytes === null || asset.bytes <= 0 || asset.bytes > PHIS_BILLING_RENDER_LOGO_MAX_BYTES) return `The logo is at most ${PHIS_BILLING_RENDER_LOGO_MAX_BYTES} bytes.`;
  return null;
}

/** An accent colour as stored: `#rrggbb` in lower case; throws for anything else. */
export function readPhisBillingAccentColor(value: string): string {
  const color = value.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/u.test(color)) throw new Error("The accent colour is #rrggbb.");
  return color;
}
