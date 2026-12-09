import type { PhisBillingDocumentContent } from "@phis/contracts/billing";
import {
  PHIS_BILLING_RENDER_LOGO_MAX_BYTES, PHIS_BILLING_RENDER_MAX_BYTES, PHIS_BILLING_RENDERER_TEXT_KEY_MAX, PHIS_BILLING_RENDERER_TEXT_MAX,
  PHIS_BILLING_RENDERER_TEXT_CONTEXT_MAX, PHIS_BILLING_RENDERER_TEXTS_MAX, PhisBillingRendererFlag, isPhisBillingRendererTextContext,
  phisBillingRendererTextContext, type PhisBillingRenderBranding, type PhisBillingRendererProbe,
} from "@phis/contracts/billing-renderer";

import { buildAddonTranslationContext } from "../translation-context.ts";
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
  const texts = readPhisBillingRendererTexts(probe.texts);
  const contexts = readPhisBillingRendererTextContexts(probe.contexts, texts);
  assertPhisBillingRendererKeysHold(texts, contexts);
  return { formats: ["application/pdf"], flags: probe.flags!, texts, ...(contexts ? { contexts } : {}) };
}

/**
 * A probe's words as Core records them, or the reason they are not words it can keep: keys the renderer's
 * own names, each word a translatable text of one line (`PhisBillingRendererProbe.texts`).
 */
function readPhisBillingRendererTexts(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The renderer's probe declares no texts: its own words by key.");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > PHIS_BILLING_RENDERER_TEXTS_MAX) {
    throw new Error(`The renderer's probe declares 1 to ${PHIS_BILLING_RENDERER_TEXTS_MAX} texts.`);
  }
  for (const [key, text] of entries) {
    if (key.length > PHIS_BILLING_RENDERER_TEXT_KEY_MAX || !TEXT_KEY.test(key)) {
      throw new Error(`The renderer's text key ${JSON.stringify(key.slice(0, 80))} is not a letter followed by letters, digits, . or -, at most ${PHIS_BILLING_RENDERER_TEXT_KEY_MAX} characters.`);
    }
    if (typeof text !== "string" || text === "" || text.trim() !== text || text.length > PHIS_BILLING_RENDERER_TEXT_MAX || /[\u0000-\u001f\u007f]/u.test(text)) {
      throw new Error(`The renderer's text ${key} is not one line of 1 to ${PHIS_BILLING_RENDERER_TEXT_MAX} characters without surrounding spaces.`);
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

/**
 * A probe's context qualifiers (`PhisBillingRendererProbe.contexts`), or the reason they are not: each names
 * a key of `texts` and is a qualifier a translator reads. `undefined` where the probe qualifies nothing.
 */
function readPhisBillingRendererTextContexts(value: unknown, texts: Readonly<Record<string, string>>): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The renderer's probe contexts are a qualifier by key of its texts.");
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, qualifier] of entries) {
    if (!Object.hasOwn(texts, key)) throw new Error(`The renderer's probe qualifies ${JSON.stringify(key.slice(0, 80))}, which is not a key of its texts.`);
    if (!isPhisBillingRendererTextContext(qualifier)) {
      throw new Error(`The renderer's context of ${key} is not a qualifier of letters, digits, spaces, , . or -, at most ${PHIS_BILLING_RENDERER_TEXT_CONTEXT_MAX} characters.`);
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) as Record<string, string> : undefined;
}

/**
 * No two different words of one context with the same first 50 characters -- the translation store's key,
 * which would hold only one of them. The same opening under two contexts is two keys.
 */
function assertPhisBillingRendererKeysHold(texts: Readonly<Record<string, string>>, contexts: Readonly<Record<string, string>> | undefined) {
  const openings = new Map<string, string>();
  for (const [key, text] of Object.entries(texts)) {
    const slot = `${contexts?.[key] ?? ""}\u0000${text.slice(0, STORE_KEY_PREFIX)}`;
    const other = openings.get(slot);
    if (other !== undefined && other !== text) {
      throw new Error(`The renderer's texts ${JSON.stringify(other.slice(0, 60))} and ${JSON.stringify(text.slice(0, 60))} open with the same ${STORE_KEY_PREFIX} characters in one context, which the translation store keeps as one; word one differently.`);
    }
    openings.set(slot, text);
  }
}

/**
 * A probe's words grouped by the context they are kept under below the Add-on's name (`billing document`,
 * `billing document, <qualifier>`): each context with its distinct words, and the keys that print each word.
 */
export function groupPhisBillingRendererTexts(probe: Pick<PhisBillingRendererProbe, "texts" | "contexts">) {
  const groups = new Map<string, { context: string; words: string[]; keys: Map<string, string[]> }>();
  for (const [key, word] of Object.entries(probe.texts)) {
    const context = phisBillingRendererTextContext(probe.contexts?.[key]);
    let group = groups.get(context);
    if (!group) groups.set(context, group = { context, words: [], keys: new Map() });
    const keys = group.keys.get(word);
    if (keys) keys.push(key);
    else { group.words.push(word); group.keys.set(word, [key]); }
  }
  return [...groups.values()];
}

/** The stored context a renderer's word is kept under in the Site's translation store, as `translations:v1` builds it. */
export function phisBillingRendererTextsContext(addonId: string, context: string = phisBillingRendererTextContext()): string {
  return buildAddonTranslationContext(addonId, context);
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

/** The logo types and size a renderer is handed (`PhisBillingRenderBranding.logo`): raster pictures it draws. */
export const PHIS_BILLING_RENDER_LOGO_TYPES = ["image/png", "image/jpeg"] as const;
/** The Asset types Core takes as the Site's logo: those, and an SVG, which Core rasterises to a PNG itself. */
export const PHIS_BILLING_RENDER_LOGO_SOURCE_TYPES = [...PHIS_BILLING_RENDER_LOGO_TYPES, "image/svg+xml"] as const;
export type PhisBillingRenderLogoType = NonNullable<PhisBillingRenderBranding["logo"]>["contentType"];

/** Whether a Media Asset may be the Site's billing logo; the reason where it may not. */
export function phisBillingRenderLogoGap(asset: { contentType: string; bytes: number | null }): string | null {
  if (!(PHIS_BILLING_RENDER_LOGO_SOURCE_TYPES as readonly string[]).includes(asset.contentType)) {
    return "The logo is a PNG, JPEG or SVG Asset (Core rasterises an SVG to a PNG for the renderer).";
  }
  if (asset.bytes === null || asset.bytes <= 0 || asset.bytes > PHIS_BILLING_RENDER_LOGO_MAX_BYTES) return `The logo is at most ${PHIS_BILLING_RENDER_LOGO_MAX_BYTES} bytes.`;
  return null;
}

/** An accent colour as stored: `#rrggbb` in lower case; throws for anything else. */
export function readPhisBillingAccentColor(value: string): string {
  const color = value.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/u.test(color)) throw new Error("The accent colour is #rrggbb.");
  return color;
}

/**
 * What the Site's published Theme (`phis.sites.theme`) gives a billing document's look, read without phis-ui:
 * the accent is the primary colour -- light mode's where the Theme sets one per mode
 * (`palette.modes.light.seed.colorPrimary`), else the Theme's (`palette.seed.colorPrimary`) -- as `#rrggbb` in
 * lower case (a `#rgb` is spelled out); the logo is the brand logo's Asset for light backgrounds
 * (`brand.logo.light`), else the one for dark ones. Either is `null` where the Theme states none in that form:
 * a colour the Theme leaves to its preset, or a logo given by address, is not guessed.
 *
 * The shape is the Theme's as the Theme editor writes it and Core already reads it (`db/sites.ts` resolves
 * the brand logo's address the same way); a change of that shape is a change here.
 */
export function readPhisBillingThemeBranding(theme: unknown): { accentColor: string | null; logoAssetId: number | null } {
  const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);
  const root = record(theme);
  const palette = record(root?.palette);
  const color = (value: unknown) => {
    if (typeof value !== "string") return null;
    const hex = value.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/u.test(hex)) return hex;
    return /^#[0-9a-f]{3}$/u.test(hex) ? `#${[...hex.slice(1)].map(digit => digit + digit).join("")}` : null;
  };
  const accentColor = color(record(record(record(palette?.modes)?.light)?.seed)?.colorPrimary) ?? color(record(palette?.seed)?.colorPrimary);
  const logos = record(record(root?.brand)?.logo);
  const assetOf = (picture: unknown) => {
    const entry = record(picture);
    return entry?.sourceKind === "asset" && Number.isSafeInteger(entry.assetId) && (entry.assetId as number) > 0 ? entry.assetId as number : null;
  };
  return { accentColor, logoAssetId: assetOf(logos?.light) ?? assetOf(logos?.dark) };
}
