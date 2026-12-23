import type { Pool } from "pg";
import type { PhisBillingDocumentKind } from "@phis/contracts/billing";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";
import type { PhisBillingRendererProbe, PhisBillingRendererServiceContext, PhisBillingRendererV1 } from "@phis/contracts/billing-renderer";
import { PHIS_SERVICE_INTERFACE_DIGESTS, PHIS_SERVICE_KINDS, PhisAddonInstallationFlag } from "@phis/contracts/addon";

import {
  allowPhisBillingSource, deletePhisBillingRenderer, denyPhisBillingSource, listPhisBillingDocuments, listPhisBillingSources, readPhisBillingDocument,
  readPhisBillingRenderer, readPhisBillingSiteTheme, recordPhisBillingRendererProbe, retryPhisBillingRenderTask, writePhisBillingDocument,
  writePhisBillingRenderer, type PhisBillingRendererSelection,
} from "../db/billing.mts";
import { retryPhisPaymentRecordTasks } from "../db/payment-records.mts";
import { ensurePhiSiteMessageId } from "../db/translation-message.mts";
import { closePhisBillingSeriesOf, createPhisBillingSeriesOf, editPhisBillingSeriesOf, listPhisBillingSeriesOf, previewPhisBillingSeriesOf } from "../lib/billing/series.ts";
import { PHIS_BILLING_KINDS, PhisBillingError } from "../lib/billing/validation.ts";
import {
  PHIS_BILLING_RENDERER_PROBE_TIMEOUT_MS, groupPhisBillingRendererTexts, phisBillingRenderLogoGap, phisBillingRendererTextsContext,
  readPhisBillingAccentColor, readPhisBillingThemeBranding, validatePhisBillingRendererProbe,
} from "../lib/billing/renderer-rules.ts";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import { digestPhisAddonManifest } from "../lib/addons/manifest.ts";
import { PHIS_ADDON_FLAG_GLOBALLY_ENABLED, PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED } from "../lib/constants/server-addons.ts";
import { PhisMediaSpaceKind } from "../lib/constants/media-space-kinds.ts";
import { loadInstalledAddonRuntime, readAddonDesiredState } from "./addons.mts";
import { type FlagMap as Flags, readTrimmedFlag as optional } from "./argv.mts";

export const PHIS_BILLING_USAGE = `Use:
  phis billing source list  --site <site key>
  phis billing source allow --site <site key> --addon <@scope/name> --kinds <invoice,credit-note,reminder,receipt,confirmation>
  phis billing source deny  --site <site key> --addon <@scope/name>
  phis billing series list    --site <site key>
  phis billing series preview --site <site key> --template <text> --reset <none|yearly>
  phis billing series add     --site <site key> --key <slug> --label <text> --template <text> --reset <none|yearly> --kinds <...> [--sources <@a/b,...>] [--replaces <series id>]
                              --key customer: the Site's customer number series, without --kinds and --sources
  phis billing series edit    --site <site key> --id <series id> [--label <text>] [--kinds <...>] [--sources <@a/b,...>]
  phis billing series close   --site <site key> --id <series id>
  phis billing documents list  --site <site key> [--failed] [--limit <n>]
  phis billing documents retry --site <site key> --id <document id>
  phis billing renderer show  --site <site key>
  phis billing renderer set   --site <site key> --provider <provider key> [--logo-asset <asset id|none>] [--accent <#rrggbb|none>]
  phis billing renderer probe --site <site key>
  phis billing renderer clear --site <site key>
  phis billing renderer retry --site <site key> --document <document id>`;

function flag(flags: Flags, key: string) {
  const value = flags.get(key);
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing --${key}.\n${PHIS_BILLING_USAGE}`);
  return value.trim();
}

const list = (value: string) => [...new Set(value.split(",").map(entry => entry.trim()).filter(Boolean))];

async function site(pool: Pool, key: string) {
  const row = (await pool.query<{ id: number; key: string; time_zone: string }>("SELECT id, key, time_zone FROM phis.sites WHERE key = $1", [key])).rows[0];
  if (!row) throw new Error(`Site ${key} does not exist.`);
  return row;
}

/** The installed Add-ons whose manifest declares that they issue documents: the only ones a source or series may name. */
function issuers(root: string) {
  return readAddonDesiredState(root).addons
    .filter(addon => (addon.flags & PhisAddonInstallationFlag.Enabled) !== 0 && (addon.manifest.billing?.issues?.length ?? 0) > 0)
    .map(addon => addon.addonId);
}

/** Why an Add-on the command names cannot be a series' source; the Server's own refusal cannot tell these apart. */
function assertIssuers(root: string, sources: readonly string[]) {
  const installed = new Map(readAddonDesiredState(root).addons.map(addon => [addon.addonId, addon]));
  for (const source of sources) {
    const addon = installed.get(source);
    if (!addon) throw new Error(`${source} is not an installed Add-on.`);
    if ((addon.manifest.billing?.issues?.length ?? 0) === 0) throw new Error(`${source} does not declare billing.issues, so no series can name it.`);
    if ((addon.flags & PhisAddonInstallationFlag.Enabled) === 0) {
      throw new Error(`${source} is installed but not enabled (phis addon enable --addon ${source}).`);
    }
  }
}

const RENDERER_KIND = PHIS_SERVICE_KINDS.billingRenderer;

/** The installed Add-ons that declare a billing renderer, with their provider keys: what `set` may select. */
function installedRenderers(root: string) {
  return readAddonDesiredState(root).addons.flatMap(addon => addon.manifest.serviceProviders
    .filter(entry => entry.serviceKind === RENDERER_KIND)
    .map(entry => ({ addonId: addon.addonId, providerKey: entry.providerKey, enabled: (addon.flags & PhisAddonInstallationFlag.Enabled) !== 0,
      interfaceCurrent: entry.interfaceDigest === PHIS_SERVICE_INTERFACE_DIGESTS[RENDERER_KIND] })));
}

/**
 * The renderer a provider key names, built for the Site and checked as the tax commands check a source:
 * installed and enabled, built against this release's interface, enabled and ready on the Site, migrated,
 * and the artifact's manifest the one recorded. Called with `(null, context)`, as Core's job calls it.
 */
async function resolveRenderer(root: string, pool: Pool, providerKey: string, site: { id: number; key: string }) {
  const installed = readAddonDesiredState(root).addons.find(addon => addon.manifest.serviceProviders.some(entry => entry.serviceKind === RENDERER_KIND && entry.providerKey === providerKey));
  const descriptor = installed?.manifest.serviceProviders.find(entry => entry.serviceKind === RENDERER_KIND && entry.providerKey === providerKey);
  if (!installed || !descriptor) throw new Error(`No installed Add-on declares ${providerKey} as a billing renderer.`);
  if ((installed.flags & PhisAddonInstallationFlag.Enabled) === 0 || descriptor.interfaceDigest !== PHIS_SERVICE_INTERFACE_DIGESTS[RENDERER_KIND]) {
    throw new Error(`${installed.addonId} is not enabled or was built against another billing renderer interface.`);
  }
  const state = (await pool.query<{ flags: number; site_flags: number; configuration_status: string; manifest_digest: string; migration_version: number }>(
    `SELECT a.flags, a.manifest_digest, a.migration_version, s.flags AS site_flags, s.configuration_status
     FROM phis.server_addons a JOIN phis.site_server_addons s ON s.addon_id = a.addon_id
     WHERE a.addon_id = $1 AND s.site_id = $2`, [installed.addonId, site.id])).rows[0];
  if (!state || !(state.flags & PHIS_ADDON_FLAG_GLOBALLY_ENABLED) || !(state.site_flags & PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED)
    || state.configuration_status !== "ready" || state.manifest_digest !== installed.manifestDigest
    || state.migration_version < installed.manifest.migrationVersion) throw new Error(`${installed.addonId} is not ready for ${site.key}.`);
  const { runtime } = await loadInstalledAddonRuntime(root, installed.addonId);
  if (digestPhisAddonManifest(runtime.manifest as PhisAddonManifestV1) !== installed.manifestDigest) throw new Error(`${installed.addonId} shipped another manifest than the one installed.`);
  const factory = runtime.serviceFactories?.[descriptor.factoryExport];
  if (!factory) throw new Error(`${installed.addonId} exports no factory ${descriptor.factoryExport}.`);
  const context: PhisBillingRendererServiceContext = Object.freeze({ providerId: installed.addonId, providerKey, siteKey: site.key });
  const renderer = await factory(null, context) as PhisBillingRendererV1 | null;
  if (!renderer || typeof renderer.probe !== "function" || typeof renderer.render !== "function") throw new Error(`${installed.addonId} answered no billing renderer.`);
  return { addonId: installed.addonId, renderer };
}

async function probeRenderer(renderer: PhisBillingRendererV1) {
  return validatePhisBillingRendererProbe(await renderer.probe({ signal: AbortSignal.timeout(PHIS_BILLING_RENDERER_PROBE_TIMEOUT_MS) }));
}

/**
 * Records the renderer's words in the Site's translation store, as Core does again before every rendering
 * (`lib/billing/render-texts.ts`), so a translator finds them under Editor > Translations before the first
 * document is printed. A word the store cannot keep -- another of the context opens with the same 50
 * characters -- is named; the others are recorded.
 */
async function recordRendererTexts(pool: Pool, siteId: number, addonId: string, probe: PhisBillingRendererProbe) {
  const lines: string[] = [];
  const refused: string[] = [];
  for (const group of groupPhisBillingRendererTexts(probe)) {
    const ctx = phisBillingRendererTextsContext(addonId, group.context);
    let recorded = 0;
    for (const word of group.words) {
      try {
        await ensurePhiSiteMessageId(pool, siteId, word, ctx);
        recorded += 1;
      } catch {
        refused.push(`${word} (${ctx})`);
      }
    }
    lines.push(`${recorded} of ${group.words.length} words recorded in the Site's translations under "${ctx}".`);
  }
  return [...lines,
    ...refused.map(word => `not recorded (the store holds another text with the same first 50 characters; phis translations import --replace-source): ${word}`)];
}

/** A Media Asset of the Site that may be its billing logo; `null` for `none` (the Theme's brand logo again). */
async function readLogoAsset(pool: Pool, siteId: number, value: string): Promise<number | null> {
  if (value === "none") return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("--logo-asset is an Asset id or none.");
  const asset = (await pool.query<{ content_type: string; bytes: string | null; space_kind: number }>(
    `SELECT a.content_type, a.bytes::text, s.kind AS space_kind FROM phis.media_assets a
       JOIN phis.media_spaces s ON s.id = a.space_id AND s.site_id = a.site_id
      WHERE a.site_id = $1 AND a.id = $2`,
    [siteId, id])).rows[0];
  if (!asset) throw new Error(`Asset ${id} is not in this Site's Media library.`);
  // A person's own files go with their account; what every document prints never comes from one.
  if (asset.space_kind === PhisMediaSpaceKind.User) throw new Error(`Asset ${id} lies in a personal Space; the logo is a file of the Site's library.`);
  const gap = phisBillingRenderLogoGap({ contentType: asset.content_type, bytes: asset.bytes === null ? null : Number(asset.bytes) });
  if (gap) throw new Error(gap);
  return id;
}

/**
 * The selection as printed, with the branding a document gets: the operator's override, else what the Site's
 * published Theme gives (`readPhisBillingThemeBranding`), as `readPhisBillingBranding` hands it.
 */
async function describeRenderer(pool: Pool, selection: PhisBillingRendererSelection) {
  const { texts, contexts, ...probe } = selection.probe;
  const theme = readPhisBillingThemeBranding(await readPhisBillingSiteTheme(pool, selection.siteId));
  const logoId = selection.logoAssetId ?? theme.logoAssetId;
  const asset = logoId === null ? null : (await pool.query<{ content_type: string; bytes: string | null }>(
    "SELECT content_type, bytes::text FROM phis.media_assets WHERE site_id = $1 AND id = $2", [selection.siteId, logoId])).rows[0] ?? null;
  const gap = logoId === null ? null : asset ? phisBillingRenderLogoGap({ contentType: asset.content_type, bytes: asset.bytes === null ? null : Number(asset.bytes) }) : "the Asset is gone";
  const logo = logoId === null ? "none (the seller's name is printed)"
    : `Asset ${logoId} (${selection.logoAssetId !== null ? "override" : "the Theme's brand logo"})${gap ? `, not printed: ${gap}` : ""}`;
  const accent = selection.accentColor !== null ? `${selection.accentColor} (override)`
    : theme.accentColor !== null ? `${theme.accentColor} (the Theme's primary colour)` : "none (the renderer's own)";
  return [`${selection.providerKey} (${selection.providerAddonId})`,
    `probe ${JSON.stringify(probe)}, ${Object.keys(texts ?? {}).length} words (${Object.keys(contexts ?? {}).length} qualified), at ${selection.probedAt}`,
    `logo ${logo}`, `accent ${accent}`];
}

/** What `phis billing ...` does, as data plus the lines to print. Refusals of `billing:v1` read as errors. */
export async function runPhisBillingCommand(root: string, pool: Pool, words: readonly string[], flags: Flags) {
  try {
    return await run(root, pool, words, flags);
  } catch (error) {
    if (error instanceof PhisBillingError) throw new Error(`${error.code}: ${error.message}`);
    throw error;
  }
}

async function run(root: string, pool: Pool, words: readonly string[], flags: Flags) {
  const selected = await site(pool, flag(flags, "site").toLowerCase());
  const [group, command] = words;

  if (group === "source") {
    if (command === "list") {
      const sources = await listPhisBillingSources(pool, selected.id);
      return { data: { site: selected.key, sources },
        lines: sources.length ? sources.map(source => `${source.addonId}  ${source.kinds.join(",")}  ${source.grantedAt}`) : [`No source may issue billing documents at ${selected.key}.`] };
    }
    const addonId = flag(flags, "addon");
    if (command === "deny") {
      const changed = await denyPhisBillingSource(pool, selected.id, addonId);
      return { data: { site: selected.key, addonId, changed }, lines: [changed ? `${addonId} issues no more documents at ${selected.key}.` : `No change: ${addonId} was not allowed.`] };
    }
    if (command !== "allow") throw new Error(PHIS_BILLING_USAGE);
    const installed = readAddonDesiredState(root).addons.find(addon => addon.addonId === addonId);
    if (!installed) throw new Error(`${addonId} is not an installed Add-on.`);
    const kinds = list(flag(flags, "kinds"));
    if (kinds.some(kind => !PHIS_BILLING_KINDS.includes(kind as PhisBillingDocumentKind))) throw new Error(`--kinds is a list of ${PHIS_BILLING_KINDS.join(", ")}.`);
    // What the operator allows is at most what the manifest says it issues, which is what the operator was shown.
    const declared = installed.manifest.billing?.issues ?? [];
    const undeclared = kinds.filter(kind => !declared.includes(kind as PhisBillingDocumentKind));
    if (undeclared.length) throw new Error(`${addonId} does not declare that it issues ${undeclared.join(", ")} (billing.issues: ${declared.join(", ") || "none"}).`);
    await allowPhisBillingSource(pool, selected.id, addonId, kinds as PhisBillingDocumentKind[]);
    return { data: { site: selected.key, addonId, kinds }, lines: [`${addonId} may issue ${kinds.join(", ")} at ${selected.key}.`] };
  }

  if (group === "series") {
    const timeZone = selected.time_zone;
    const describe = (series: Awaited<ReturnType<typeof listPhisBillingSeriesOf>>[number]) =>
      `${series.id}  ${series.key}  ${series.template} (${series.reset})  next ${series.next}  ${series.kinds.join(",") || "customers"}  sources ${series.sources.join(",") || "-"}`
      + `${series.closedAt ? `  closed ${series.closedAt}` : ""}  ${series.label}`;
    if (command === "list") {
      const series = await listPhisBillingSeriesOf(pool, selected.id, timeZone);
      return { data: { site: selected.key, series }, lines: series.length ? series.map(describe) : [`${selected.key} has no number series.`] };
    }
    if (command === "preview") {
      const preview = await previewPhisBillingSeriesOf(pool, selected.id, timeZone, { template: flag(flags, "template"), reset: flag(flags, "reset") });
      return { data: { site: selected.key, ...preview }, lines: [`next ${preview.next}`] };
    }
    if (command === "add") {
      assertIssuers(root, list(optional(flags, "sources") ?? ""));
      const series = await createPhisBillingSeriesOf(pool, selected.id, timeZone, {
        key: flag(flags, "key"), label: flag(flags, "label"), template: flag(flags, "template"), reset: flag(flags, "reset"),
        kinds: optional(flags, "kinds") === undefined ? undefined : list(optional(flags, "kinds")!),
        sources: optional(flags, "sources") === undefined ? [] : list(optional(flags, "sources")!), replaces: optional(flags, "replaces"),
      }, issuers(root));
      return { data: { site: selected.key, series }, lines: [`Added: ${describe(series)}`] };
    }
    if (command === "edit") {
      assertIssuers(root, list(optional(flags, "sources") ?? ""));
      const series = await editPhisBillingSeriesOf(pool, selected.id, timeZone, flag(flags, "id"), {
        label: optional(flags, "label"), kinds: optional(flags, "kinds") === undefined ? undefined : list(optional(flags, "kinds")!),
        sources: optional(flags, "sources") === undefined ? undefined : list(optional(flags, "sources")!),
      }, issuers(root));
      if (!series) throw new Error("No such series.");
      return { data: { site: selected.key, series }, lines: [`Changed: ${describe(series)}`] };
    }
    if (command === "close") {
      const series = await closePhisBillingSeriesOf(pool, selected.id, timeZone, flag(flags, "id"));
      if (!series) throw new Error("No such series.");
      return { data: { site: selected.key, series }, lines: [`Closed: ${describe(series)}`] };
    }
    throw new Error(PHIS_BILLING_USAGE);
  }

  if (group === "documents") {
    if (command === "list") {
      const limit = optional(flags, "limit") === undefined ? 50 : Number(optional(flags, "limit"));
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("--limit is 1 to 100.");
      const page = await listPhisBillingDocuments(pool, { siteId: selected.id, statuses: flags.get("failed") === true ? ["failed"] : null }, { cursor: null, limit });
      const documents = page.documents.map(document => document.record);
      return { data: { site: selected.key, documents },
        lines: documents.length ? documents.map(document => `${document.id}  ${document.issuedAt}  ${document.kind}  ${document.number ?? "-"}  ${document.status}`
          + `  ${document.issuer.name}  ${document.total.currency} ${document.total.minor}  ${document.reference}  ${document.label}`
          + (document.rendering?.state === "pending" ? `  rendering: ${document.rendering.error ?? "waiting"}` : "")) : ["No documents."] };
    }
    if (command === "retry") {
      const id = flag(flags, "id");
      const document = await withPoolTransaction(pool, async db => {
        const current = await readPhisBillingDocument(db, selected.id, id, true);
        if (!current) throw new Error("No such document.");
        if (current.record.source.kind !== "provider" || current.record.status !== "failed" || !current.record.payment) {
          throw new Error("Only a Provider's document whose fetching was given up is retried.");
        }
        // The event is owed to the source and the seller; the server's job delivers it. The CLI writes none of it, the job re-records it.
        current.record.status = "pending"; current.record.version += 1;
        await writePhisBillingDocument(db, current);
        await retryPhisPaymentRecordTasks(db, selected.id, current.record.payment.paymentId, "documents");
        return current.record;
      });
      return { data: { site: selected.key, document }, lines: [`${document.id} is pending again; payments.records.collect asks the Provider at its next run.`] };
    }
  }

  if (group === "renderer") {
    const current = await readPhisBillingRenderer(pool, selected.id);
    if (command === "show") {
      const installed = installedRenderers(root);
      return { data: { site: selected.key, renderer: current, installed },
        lines: [...(current ? await describeRenderer(pool, current) : [`${selected.key} has no billing renderer selected; Core renders nothing.`]),
          ...installed.map(entry => `installed: ${entry.providerKey} (${entry.addonId})${entry.enabled ? "" : " disabled"}${entry.interfaceCurrent ? "" : " built for another interface"}`)] };
    }
    if (command === "set") {
      const providerKey = flag(flags, "provider");
      const { addonId, renderer } = await resolveRenderer(root, pool, providerKey, selected);
      const probe = await probeRenderer(renderer);
      const logo = optional(flags, "logo-asset");
      const accent = optional(flags, "accent");
      const selection = await writePhisBillingRenderer(pool, {
        siteId: selected.id, providerAddonId: addonId, providerKey, probe,
        logoAssetId: logo === undefined ? current?.logoAssetId ?? null : await readLogoAsset(pool, selected.id, logo),
        accentColor: accent === undefined ? current?.accentColor ?? null : accent === "none" ? null : readPhisBillingAccentColor(accent),
      });
      const recorded = await recordRendererTexts(pool, selected.id, addonId, probe);
      return { data: { site: selected.key, renderer: selection },
        lines: [`${selected.key} renders billing documents with:`, ...await describeRenderer(pool, selection), ...recorded] };
    }
    if (command === "probe") {
      if (!current) throw new Error(`${selected.key} has no billing renderer selected.`);
      const { addonId, renderer } = await resolveRenderer(root, pool, current.providerKey, selected);
      if (addonId !== current.providerAddonId) throw new Error(`${current.providerKey} is now declared by ${addonId}; select it again with set.`);
      const probe = await probeRenderer(renderer);
      await recordPhisBillingRendererProbe(pool, selected.id, probe);
      const recorded = await recordRendererTexts(pool, selected.id, addonId, probe);
      const selection = (await readPhisBillingRenderer(pool, selected.id))!;
      return { data: { site: selected.key, renderer: selection }, lines: [...await describeRenderer(pool, selection), ...recorded] };
    }
    if (command === "clear") {
      const removed = await deletePhisBillingRenderer(pool, selected.id);
      return { data: { site: selected.key, removed },
        lines: [removed ? `${selected.key} has no billing renderer any more; issuing with file "render" is refused, and what waits for a rendering keeps waiting.`
          : `No change: ${selected.key} had no billing renderer.`] };
    }
    if (command === "retry") {
      const documentId = flag(flags, "document");
      if (!await retryPhisBillingRenderTask(pool, selected.id, documentId)) throw new Error("That document waits for no rendering.");
      return { data: { site: selected.key, documentId }, lines: [`${documentId} is rendered at the next run of billing.documents.render.`] };
    }
  }
  throw new Error(PHIS_BILLING_USAGE);
}
