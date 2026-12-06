import type { PhisBillingDocumentContent } from "@phis/contracts/billing";
import {
  PHIS_BILLING_RENDER_LOGO_MAX_BYTES, PHIS_BILLING_RENDER_MAX_BYTES, PHIS_BILLING_RENDERER_TEXT_KEY_MAX, PHIS_BILLING_RENDERER_TEXT_MAX,
  PHIS_BILLING_RENDERER_TEXTS_CONTEXT, PHIS_BILLING_RENDERER_TEXTS_MAX, PhisBillingRendererFlag, type PhisBillingRendererProbe,
} from "@phis/contracts/billing-renderer";

import { isPhiSameWrittenLanguage, resolvePhiLocaleCapability } from "../locale.ts";

/**
 * The rules of the billing renderer (`@phis/server/service/billing-renderer`; PAYMENTS.md, billing documents):
 * what a probe must say, what a recorded probe covers, and what Core takes as a rendering. Pure, so the CLI
 * that selects a renderer and the job that asks it judge alike.
 */

/** Core's deadline for a renderer's probe and for one rendering. */
export const PHIS_BILLING_RENDERER_PROBE_TIMEOUT_MS = 15_000;
export const PHIS_BILLING_RENDER_TIMEOUT_MS = 60_000;

const KNOWN_FLAGS = Object.values(PhisBillingRendererFlag).reduce((mask, bit) => mask | bit, 0);
const TEXT_KEY = /^[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)*$/u;
/** What the translation store's key covers of a text (TRANSLATIONS.md; decided, never changed). */
const STORE_KEY_PREFIX = 50;

/** A renderer's probe as Core records it; throws with the reason where it does not hold the contract. */
export function validatePhisBillingRendererProbe(value: unknown): PhisBillingRendererProbe {
  const probe = value as Partial<PhisBillingRendererProbe> | null;
  if (!probe || typeof probe !== "object") throw new Error("The renderer answered no probe.");
  if (!Array.isArray(probe.formats) || !probe.formats.includes("application/pdf") || probe.formats.some(format => format !== "application/pdf")) {
    throw new Error("The renderer's probe does not list application/pdf, the one format Core asks for.");
  }
  if (!Number.isInteger(probe.flags) || (probe.flags! & ~KNOWN_FLAGS) !== 0 || probe.flags! < 0) throw new Error("The renderer's probe flags are not PhisBillingRendererFlag bits.");
  return { formats: ["application/pdf"], flags: probe.flags!, texts: readPhisBillingRendererTexts(probe.texts) };
}

/**
 * A probe's words as Core records them, or the reason they are not words it can keep: keys the renderer's
 * own names, each word a translatable text of one line (`PhisBillingRendererProbe.texts`), and no two
 * different words with the same first 50 characters -- the translation store's key, which would hold only
 * one of them.
 */
function readPhisBillingRendererTexts(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The renderer's probe declares no texts: its own words by key.");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > PHIS_BILLING_RENDERER_TEXTS_MAX) {
    throw new Error(`The renderer's probe declares 1 to ${PHIS_BILLING_RENDERER_TEXTS_MAX} texts.`);
  }
  const openings = new Map<string, string>();
  for (const [key, text] of entries) {
    if (key.length > PHIS_BILLING_RENDERER_TEXT_KEY_MAX || !TEXT_KEY.test(key)) {
      throw new Error(`The renderer's text key ${JSON.stringify(key.slice(0, 80))} is not a letter followed by letters, digits, . or -, at most ${PHIS_BILLING_RENDERER_TEXT_KEY_MAX} characters.`);
    }
    if (typeof text !== "string" || text === "" || text.trim() !== text || text.length > PHIS_BILLING_RENDERER_TEXT_MAX || /[\u0000-\u001f\u007f]/u.test(text)) {
      throw new Error(`The renderer's text ${key} is not one line of 1 to ${PHIS_BILLING_RENDERER_TEXT_MAX} characters without surrounding spaces.`);
    }
    const opening = text.slice(0, STORE_KEY_PREFIX);
    const other = openings.get(opening);
    if (other !== undefined && other !== text) {
      throw new Error(`The renderer's texts ${JSON.stringify(other.slice(0, 60))} and ${JSON.stringify(text.slice(0, 60))} open with the same ${STORE_KEY_PREFIX} characters, which the translation store keeps as one; word one differently.`);
    }
    openings.set(opening, text);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/** The context a renderer's words are kept under in the Site's translation store, as `translations:v1` builds it. */
export function phisBillingRendererTextsContext(addonId: string): string {
  return `${addonId}: ${PHIS_BILLING_RENDERER_TEXTS_CONTEXT}`;
}

/**
 * The locale of the Site's translation store a document's words are read in: the document's locale where the
 * Site offers it, else the Site's locale of the same written language (`de-CH` reads `de` on a Site that
 * offers `de`, and `de` reads `de-CH` on one that offers only that), else the document's locale itself;
 * `null` for a locale Core does not know, whose words are printed as declared.
 */
export function phisBillingRenderTextsLocale(documentLocale: string, siteLocales: readonly string[]): string | null {
  const wanted = resolvePhiLocaleCapability(documentLocale);
  if (!wanted) return null;
  const offered = siteLocales.flatMap(locale => resolvePhiLocaleCapability(locale)?.locale ?? []);
  return offered.find(locale => locale === wanted.locale)
    ?? offered.find(locale => isPhiSameWrittenLanguage(locale, wanted.locale))
    ?? wanted.locale;
}

/**
 * Why a recorded probe does not cover a document's content, in an operator's words; `null` where it does: a
 * printed payment code only where its bit is set. Every locale is covered: the renderer's words are the
 * Site's to translate.
 */
export function phisBillingRendererGap(probe: PhisBillingRendererProbe, content: Pick<PhisBillingDocumentContent, "payment">): string | null {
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
