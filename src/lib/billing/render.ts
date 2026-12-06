import "server-only";

import { createHash } from "node:crypto";

import type { PhisBillingRenderBranding, PhisBillingRendererServiceContext, PhisBillingRendererV1 } from "@phis/contracts/billing-renderer";
import { PHIS_BILLING_RENDER_LOGO_MAX_BYTES } from "@phis/contracts/billing-renderer";
import { PHIS_SERVICE_KINDS } from "@phis/contracts/addon";

import {
  claimDuePhisBillingRenderTasks, finishPhisBillingRenderTask, readPhisBillingDocument, readPhisBillingRenderer, type PhisBillingRenderTask,
  type PhisBillingRendererSelection,
} from "@/db/billing.mts";
import { getMediaAssetBySiteAndId } from "@/db/media";
import { getMediaStorageProfile } from "@/db/media-spaces";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { resolvePhisServiceProvider } from "@/lib/addons/services";
import { getPool } from "@/lib/db";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { createPhisMediaStorageServiceForProfile } from "@/lib/media-storage";
import { nextPhisPaymentRecordAttempt } from "@/lib/payments/records";
import { listPhisBillingListeners } from "./capability.ts";
import { storeRenderedPhisBillingFile } from "./documents.ts";
import { resolvePhisBillingRenderTexts } from "./render-texts.ts";
import {
  PHIS_BILLING_RENDER_TIMEOUT_MS, PHIS_BILLING_RENDERER_PROBE_TIMEOUT_MS, phisBillingRenderLogoGap, phisBillingRendererGap, readPhisBillingRenderResult,
  validatePhisBillingRendererProbe, type PhisBillingRenderLogoType,
} from "./renderer-rules.ts";

/**
 * Core's rendering of issued documents (`file: "render"`; PAYMENTS.md, billing documents): the Core job
 * `billing.documents.render`, and the attempt made right after `issue`. Each document is taken under a lease,
 * handed to the Site's selected renderer (`@phis/server/service/billing-renderer`) as Core stores it, with the
 * renderer's words in the document's language (`render-texts.ts`), and its answer stored as the document's
 * file. What fails is asked again -- after 5 and 15 minutes, an hour, six hours, then daily -- with the reason
 * kept for staff; nothing is given up and nothing is voided for waiting.
 */

export const PHIS_BILLING_RENDER_BATCH = 20;
const LEASE_SECONDS = 300;
/**
 * The attempts that wait for the Site's translation provider: a file is printed once and kept, so a word
 * standing in for a provider that failed (a paused DeepL, a quota run out) is asked again with the next
 * attempts (after 5 and 15 minutes) rather than printed for good. From the third attempt on the document is
 * printed with what the store answers, the declared word where nothing else is -- nobody is waited for longer.
 */
export const PHIS_BILLING_RENDER_TRANSLATION_WAITS = 2;

/**
 * The renderer a selection names, built for one Site: the installed Add-on that declares it, its adapter, and
 * the language its words are declared in (the manifest's `sourceLocale`).
 */
export type PhisBillingRendererResolver = (selection: PhisBillingRendererSelection, siteKey: string) => Promise<{
  addonId: string;
  renderer: PhisBillingRendererV1;
  sourceLocale: string;
}>;
/** The Site's branding as a renderer is handed it. */
export type PhisBillingBrandingReader = (selection: PhisBillingRendererSelection, siteKey: string) => Promise<PhisBillingRenderBranding>;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)) || "The renderer failed.";

/**
 * One run: the renderings that are due (or the one `documentId` names), each stored, skipped, or asked again.
 * Answers what was done and the Sites whose documents became available, for the event delivery.
 */
export async function renderDuePhisBillingDocuments(input: {
  signal: AbortSignal;
  resolveRenderer: PhisBillingRendererResolver;
  readBranding: PhisBillingBrandingReader;
  listeners: () => readonly string[];
  documentId?: string;
  limit?: number;
  failed?: (task: PhisBillingRenderTask, error: unknown) => void;
}): Promise<{ claimed: number; rendered: number; skipped: number; waiting: number; siteIds: number[] }> {
  const pool = getPool();
  const tasks = await claimDuePhisBillingRenderTasks(pool, input.limit ?? PHIS_BILLING_RENDER_BATCH, LEASE_SECONDS, input.documentId ?? null);
  let rendered = 0; let skipped = 0; let waiting = 0;
  const siteIds = new Set<number>();
  for (const task of tasks) {
    if (input.signal.aborted) {
      await finishPhisBillingRenderTask(pool, task, { state: "retry", next: new Date(), error: "The run ended before this document's turn." });
      waiting += 1;
      continue;
    }
    try {
      const outcome = await renderOne(task, input);
      if (outcome === "rendered") { rendered += 1; siteIds.add(task.siteId); } else skipped += 1;
    } catch (error) {
      input.failed?.(task, error);
      await finishPhisBillingRenderTask(pool, task, { state: "retry", next: nextPhisPaymentRecordAttempt(task.attempts), error: message(error) });
      waiting += 1;
    }
  }
  return { claimed: tasks.length, rendered, skipped, waiting, siteIds: [...siteIds] };
}

async function renderOne(task: PhisBillingRenderTask, input: Parameters<typeof renderDuePhisBillingDocuments>[0]): Promise<"rendered" | "skipped"> {
  const pool = getPool();
  const document = await readPhisBillingDocument(pool, task.siteId, task.documentId);
  if (!document || document.record.status !== "pending" || document.storageKey || !document.record.content) {
    await finishPhisBillingRenderTask(pool, task, { state: "skipped" });
    return "skipped";
  }
  const selection = await readPhisBillingRenderer(pool, task.siteId);
  if (!selection) throw new Error("This Site has no billing renderer selected (phis billing renderer set).");
  const record = document.record;
  const content = record.content!;
  const corrected = record.correctsId ? await readPhisBillingDocument(pool, task.siteId, record.correctsId) : null;
  const { addonId, renderer, sourceLocale } = await input.resolveRenderer(selection, task.siteKey);
  // Asked again here, so the words handed over are those of the renderer that prints, upgraded or not.
  const probe = validatePhisBillingRendererProbe(await renderer.probe({
    signal: AbortSignal.any([input.signal, AbortSignal.timeout(PHIS_BILLING_RENDERER_PROBE_TIMEOUT_MS)]),
  }));
  const gap = phisBillingRendererGap(probe, content);
  if (gap) throw new Error(gap);
  const words = await resolvePhisBillingRenderTexts({
    addonId, sourceLocale, siteId: task.siteId, siteKey: task.siteKey, locale: content.locale, texts: probe.texts,
  });
  if (words.provisional && task.attempts < PHIS_BILLING_RENDER_TRANSLATION_WAITS) {
    throw new Error("The Site's translation provider did not answer for every word of this document; it is asked again before the document is printed.");
  }
  const branding = await input.readBranding(selection, task.siteKey);
  const answer = await renderer.render({
    document: {
      id: record.id, kind: record.kind, number: record.number, label: record.label, issuer: record.issuer, issuedAt: record.issuedAt, dueAt: record.dueAt,
      total: record.total, reference: record.reference, content,
      corrects: corrected ? { kind: corrected.record.kind, number: corrected.record.number, issuedAt: corrected.record.issuedAt } : null,
    },
    locale: content.locale, texts: words.texts, timeZone: task.timeZone, branding,
    signal: AbortSignal.any([input.signal, AbortSignal.timeout(PHIS_BILLING_RENDER_TIMEOUT_MS)]),
  });
  const body = readPhisBillingRenderResult(answer);
  const sha256 = createHash("sha256").update(body).digest("hex");
  return storeRenderedPhisBillingFile(task, { renderer: addonId, body, sha256 }, input.listeners);
}

/**
 * The selected renderer, reached through the installed Add-on that declares its provider key, checked as
 * every service provider is; refused where the declaring Add-on is not the one selected. The factory is
 * called with `(null, context)`. Its words' language is the installed manifest's `sourceLocale`, which the
 * manifest must state for a renderer.
 */
export const resolvePhisBillingRenderer: PhisBillingRendererResolver = async (selection, siteKey) => {
  const resolved = await resolvePhisServiceProvider(PHIS_SERVICE_KINDS.billingRenderer, selection.providerKey, { siteId: selection.siteId });
  if (resolved.addonId !== selection.providerAddonId) throw new Error(`${selection.providerKey} is now declared by ${resolved.addonId}, not the selected ${selection.providerAddonId}.`);
  const context: PhisBillingRendererServiceContext = Object.freeze({ providerId: resolved.addonId, providerKey: selection.providerKey, siteKey });
  const renderer = await resolved.factory(null, context) as PhisBillingRendererV1 | null;
  if (!renderer || typeof renderer.probe !== "function" || typeof renderer.render !== "function") throw new Error(`${resolved.addonId} answered no billing renderer.`);
  const sourceLocale = getPhisAddonInstalledManifest()[resolved.addonId]?.manifest.sourceLocale;
  if (!sourceLocale) throw new Error(`${resolved.addonId} states no sourceLocale, the language of its words.`);
  return { addonId: resolved.addonId, renderer, sourceLocale };
};

/** The Site's branding: the logo Asset's bytes as stored (still a PNG, JPEG or SVG within the bound), the accent colour. */
export const readPhisBillingBranding: PhisBillingBrandingReader = async (selection, siteKey) => {
  let logo: PhisBillingRenderBranding["logo"] = null;
  if (selection.logoAssetId !== null) {
    const asset = await getMediaAssetBySiteAndId(selection.siteId, selection.logoAssetId);
    const gap = asset ? phisBillingRenderLogoGap(asset) : "The logo Asset is gone.";
    if (gap || !asset) throw new Error(gap ?? "The logo Asset is gone.");
    const profile = await getMediaStorageProfile(selection.siteId, asset.storageProfileId);
    if (!profile) throw new Error("The logo's Storage Profile is unavailable.");
    const stream = await (await createPhisMediaStorageServiceForProfile(profile, siteKey)).getObjectStream(asset.storageKey);
    if (!stream) throw new Error("The logo's file is missing from its storage.");
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > PHIS_BILLING_RENDER_LOGO_MAX_BYTES) throw new Error(`The logo is at most ${PHIS_BILLING_RENDER_LOGO_MAX_BYTES} bytes.`);
    logo = { contentType: asset.contentType as PhisBillingRenderLogoType, bytes };
  }
  return { logo, accentColor: selection.accentColor };
};

/**
 * The Core job `billing.documents.render`, and the attempt `issue` asks for right away (`documentId`): the
 * installed renderer and the stored branding, each failure logged; the Sites whose documents became
 * available have `billing-document.changed` delivered now rather than at the next delivery run.
 */
export async function runDuePhisBillingRenders(signal: AbortSignal, documentId?: string) {
  const result = await renderDuePhisBillingDocuments({
    signal, documentId, resolveRenderer: resolvePhisBillingRenderer, readBranding: readPhisBillingBranding, listeners: listPhisBillingListeners,
    failed: (task, error) => logRuntimeEvent("warn", "billing.render.attempt_failed", {
      message: "Rendering a billing document did not succeed this time; it is asked again later.",
      siteKey: task.siteKey, error: normalizeLogThrowable(error), meta: { documentId: task.documentId, attempts: task.attempts + 1 },
    }),
  });
  for (const siteId of result.siteIds) schedulePhisAddonEventDelivery(siteId);
  return result;
}
