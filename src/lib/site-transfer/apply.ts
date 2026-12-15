import "server-only";

import {
  getSiteCurrentAreaDraft,
  getSiteCurrentAreaModulesDraft,
  getSiteCurrentPageDraft,
  publishSiteAreaModulesRevision,
  publishSiteAreaRevision,
  publishSitePageRevision,
  saveSiteAreaDraftRevision,
  saveSiteAreaModulesDraftRevision,
  saveSitePageDraftRevision,
} from "@/db/site-pages";
import { getSiteCurrentNavigationDraft, publishSiteNavigationRevision, saveSiteNavigationDraftRevision } from "@/db/site-navigation";
import { publishSiteThemeRevision, saveSiteThemeDraftRevision } from "@/db/site-theme";
import {
  readSiteTransferKeyedScopesWithDb,
  readSiteTransferPageScopesWithDb,
  readSiteTransferSettingsWithDb,
} from "@/db/site-transfer";
import { publishSiteWidgetContent, readSiteWidgetContentRowsWithDb } from "@/db/site-widget-content";
import { ensureSiteMessageId, upsertSiteTranslationForSite } from "@/db/translations";
import { updateSiteLocales, updateSiteSettings, updateSiteTimeZone } from "@/db/sites";
import { getSiteConfigBySiteId } from "@/db/site-config";
import {
  validateCmsAreaModulesWriteInput,
  validateCmsAreaPresetWriteInput,
  validateCmsPageWriteInput,
  type CmsDraftWriteState,
} from "@/lib/cms/write-validation";
import { resolvePhisCmsAreaKey, resolvePhisCmsAreaMask } from "@/lib/constants/cms-areas";
import { getPool } from "@/lib/db";
import { isPhiRecord, toPhiRecord } from "@/lib/helpers/record";
import { normalizePhiTimeZone } from "@/lib/helpers/time-zone";
import { logRuntimeEvent } from "@/lib/log";
import { applySitePageMetaPatch } from "@/lib/site-cms-write-route";
import {
  type PhisSiteTransferContent,
  type PhisSiteTransferFile,
  type PhisSiteTransferPage,
  type PhisSiteTransferPart,
} from "@/lib/site-transfer/format";
import {
  formatPhisSiteTransferPageScope,
  type PhisSiteImportPlan,
  type PhisSiteImportPlanReport,
} from "@/lib/site-transfer/plan";
import {
  collectPhisTreeDraftInstanceIds,
  mintPhisDraftInstanceIds,
  readPhisDraftInstanceRevision,
  readPhisMaxDraftSequence,
  remapPhisTransferReferences,
  replacePhisInstanceIds,
} from "@/lib/site-transfer/references";
import { readPhisKeptDraftRevisions, readPhisTreeContentBindings } from "@/lib/site-transfer/snapshot";

/**
 * The third step of `phis site import`: writing a plan through the Builder's own functions.
 *
 * Every tree goes through the validation a Builder save runs (`validateCms…WriteInput`) and is stored by
 * the save the Builder's route calls, as a Working Draft; the published revision stays live until
 * `--publish`, which then publishes through the Builder's publish functions. Nothing is written with SQL
 * of its own. What the Server cannot check -- whether a Widget's config is one its Module reads -- is why
 * the plan refuses a different Module package set unless forced.
 *
 * Draft-origin node ids the target scope does not own get new ids minted under the target's Working
 * Draft (DB.md, CMS node identity), and every reference to them in the tree moves with them. A scope with
 * no Working Draft to mint under gets one first: an empty tree saved through the same function, which the
 * real tree then replaces.
 *
 * Scope by scope, each in its own transaction, in apply order; a failure stops the import and names the
 * scope, and the scopes before it stay written as Drafts. An import never deletes a scope the file does
 * not hold.
 */

/** Who an import is written as. The operator for now; a member through a future Site route. */
export type PhisSiteImportActor = { kind: "operator" };

export type PhisSiteImportApplied = {
  part: PhisSiteTransferPart;
  scope: string;
  /** The Draft written, or the revision published; null for settings and translations. */
  revisionId: number | null;
  published: boolean;
};

export type PhisSiteImportResult = PhisSiteImportPlanReport & {
  applied: PhisSiteImportApplied[];
  translationsWritten: number;
};

type Site = { id: number; key: string; sourceLocale: string };

function describeValidation(scope: string, validated: { error: string; details?: string[] }) {
  return new Error(`${scope}: ${validated.error} ${(validated.details ?? []).join(" ")}`.trim());
}

/**
 * The content map with its keys carried over to the target, and the Asset an asset-bound Widget shows.
 * References inside text values were mapped with the tree (`remapPhisTransferReferences`).
 */
function mapContent(
  content: PhisSiteTransferContent,
  assetMap: ReadonlyMap<number, number>,
  idMap: ReadonlyMap<string, string>,
): PhisSiteTransferContent {
  return Object.fromEntries(Object.entries(content).map(([instanceId, entry]) => [
    idMap.get(instanceId) ?? instanceId,
    entry.storage === "asset"
      ? { ...entry, value: assetMap.get(entry.value as number) ?? (entry.value as number) }
      : entry,
  ]));
}

/**
 * The tree's content Widgets as a Builder save sends them: each bound Widget's value in its source field,
 * and the content version the target holds for it as the base the write builds on.
 */
async function inlineContent(siteId: number, tree: Record<string, unknown>, content: PhisSiteTransferContent) {
  const bindings = readPhisTreeContentBindings(tree);
  const rows = await readSiteWidgetContentRowsWithDb(getPool(), siteId, bindings.map((binding) => binding.instanceId));
  const byId = new Map(bindings.map((binding) => [binding.instanceId, binding]));
  const widgets = Array.isArray(tree.contentWidgets) ? tree.contentWidgets : [];
  return {
    ...tree,
    contentWidgets: widgets.map((widget) => {
      if (!isPhiRecord(widget) || typeof widget.id !== "string") return widget;
      const binding = byId.get(widget.id);
      if (!binding) return widget;
      const entry = content[widget.id];
      const config = { ...toPhiRecord(widget.config) };
      if (entry) config[binding.sourceField] = entry.value;
      return { ...widget, config, contentVersionId: rows.get(widget.id)?.currentVersionId ?? null };
    }),
  };
}

/**
 * New ids for the draft-origin nodes the import does not keep, minted under `draft`, and the sequence the
 * Draft continues from afterwards. Kept are only ids minted on this Site, and only when the file came
 * from it (`sameOrigin`).
 */
async function planInstanceIds(
  site: Site,
  sameOrigin: boolean,
  kind: "area" | "page" | "navigation",
  tree: Record<string, unknown>,
  draft: { revisionId: number; nextNodeSequence: number } | null,
) {
  const ids = collectPhisTreeDraftInstanceIds(tree, kind);
  const revisions = ids.map(readPhisDraftInstanceRevision).filter((id): id is number => id != null);
  const owned = await readPhisKeptDraftRevisions(getPool(), site.id, sameOrigin, kind, revisions);
  const foreign = ids.filter((id) => !owned.has(readPhisDraftInstanceRevision(id) ?? 0));
  if (!draft) {
    return { foreign, idMap: new Map<string, string>(), nextNodeSequence: null as number | null };
  }
  // Ids already minted under this Working Draft count towards the sequence it continues with.
  const first = Math.max(draft.nextNodeSequence, readPhisMaxDraftSequence(ids, draft.revisionId) + 1);
  const idMap = mintPhisDraftInstanceIds(foreign, kind, draft.revisionId, first);
  return { foreign, idMap, nextNodeSequence: first + foreign.length };
}

function auditScope(site: Site, actor: PhisSiteImportActor, part: PhisSiteTransferPart, scope: string, meta: Record<string, unknown>) {
  logRuntimeEvent("info", "site.import.scope_written", {
    message: "Site import wrote a scope.",
    siteKey: site.key,
    actorRole: actor.kind,
    targetType: `site-import-${part}`,
    targetId: scope,
    meta,
  });
}

export async function applyPhisSiteImport(
  site: Site,
  file: PhisSiteTransferFile,
  plan: PhisSiteImportPlan,
  actor: PhisSiteImportActor,
): Promise<PhisSiteImportResult> {
  const report = plan.report;
  if (!report.ready) {
    throw new Error(`The import is refused: ${report.blockers.join(" ")}`);
  }
  if (report.dryRun) {
    throw new Error("A dry run is planned, never applied.");
  }
  const publish = report.publish;
  const writes = new Set(report.scopes.filter((scope) => scope.action !== "unchanged").map((scope) => scope.scope));
  const applied: PhisSiteImportApplied[] = [];
  const publishedContent: string[] = [];
  const pool = getPool();
  const message = "Imported with phis site import.";
  const pageMap = new Map(plan.pageMap);
  const mapRefs = <T,>(value: T): T => remapPhisTransferReferences(value, { assets: plan.assetMap, pages: pageMap });
  const parts = file.parts;
  const wanted = new Set(report.parts);

  const record = (part: PhisSiteTransferPart, scope: string, revisionId: number | null, published: boolean) => {
    applied.push({ part, scope, revisionId, published });
    auditScope(site, actor, part, scope, { revisionId, published });
  };
  const collectPublishedContent = (tree: Record<string, unknown>, content: PhisSiteTransferContent) => {
    for (const binding of readPhisTreeContentBindings(tree)) {
      if (content[binding.instanceId]?.published) publishedContent.push(binding.instanceId);
    }
  };

  // Settings: the Site row itself, at once -- a Site has no Draft of its settings.
  if (wanted.has("settings") && parts.settings && writes.has("settings")) {
    const incoming = parts.settings;
    const timeZone = normalizePhiTimeZone(incoming.timeZone);
    if (!timeZone) throw new Error(`settings: "${incoming.timeZone}" is not a time zone.`);
    const config = await getSiteConfigBySiteId(site.id);
    const locales = await readSiteTransferSettingsWithDb(pool, site.id);
    if (!config || !locales) throw new Error("The target Site no longer exists.");
    await updateSiteSettings({
      id: site.id,
      name: incoming.name,
      hostname: config.hostname,
      publicBaseUrl: config.publicBaseUrl,
      defaultLocale: locales.defaultLocale,
      availableLocales: locales.availableLocales,
      supportEmail: incoming.supportEmail,
    });
    await updateSiteTimeZone(site.id, timeZone);
    await updateSiteLocales({
      siteId: site.id,
      defaultLocale: incoming.defaultLocale,
      availableLocales: [...new Set([...locales.availableLocales, ...incoming.availableLocales, incoming.defaultLocale])],
    });
    record("settings", "settings", null, false);
  }

  // Themes: no node ids, a keyed Draft each.
  for (const [key, entry] of Object.entries(wanted.has("theme") ? parts.theme?.themes ?? {} : {})) {
    const scope = `theme:${key}`;
    if (!writes.has(scope)) continue;
    const saved = await saveSiteThemeDraftRevision(site.id, { key, label: entry.label, theme: mapRefs(entry.theme), message });
    if (publish) await publishSiteThemeRevision(site.id, { key, revisionId: saved.revisionId });
    record("theme", scope, saved.revisionId, publish);
  }

  // Module selections, before the structures that may depend on them.
  for (const [area, entry] of Object.entries(wanted.has("modules") ? parts.modules?.areas ?? {} : {})) {
    const scope = `modules:${area}`;
    if (!writes.has(scope)) continue;
    const areaMask = resolvePhisCmsAreaMask(area);
    const open = await getSiteCurrentAreaModulesDraft(site.id, { areaMask });
    const validated = validateCmsAreaModulesWriteInput({
      area,
      config: mapRefs(entry.config),
      ...(open ? { draft: open.draft } : {}),
    });
    if (!validated.ok) throw describeValidation(scope, validated);
    const saved = await saveSiteAreaModulesDraftRevision(site.id, validated.value, { createdByUserId: null, message });
    if (publish) await publishSiteAreaModulesRevision(site.id, { areaMask, revisionId: saved.revisionId });
    record("modules", scope, saved.revisionId, publish);
  }

  // Site Pages the file brings and the target lacks get their scope first, so that every reference to
  // them -- from an Area, a Navigation, another Page -- has a scope id to point at.
  const pages = wanted.has("pages") ? parts.pages?.pages ?? [] : [];
  if (plan.pagesCreated.size > 0 || pages.some((page) => page.path != null)) {
    const existing = await readSiteTransferPageScopesWithDb(pool, site.id);
    for (const page of pages) {
      if (page.path == null || !writes.has(formatPhisSiteTransferPageScope(page))) continue;
      const held = existing.some((scope) => resolvePhisCmsAreaKey(scope.areaId) === page.area && scope.path === page.path);
      if (held) continue;
      const validated = validateCmsPageWriteInput({
        area: page.area,
        path: page.path,
        sourcePreset: null,
        page: {},
        overlays: [],
        layoutNodes: [],
        contentWidgets: [],
        controllerSettings: [],
      });
      if (!validated.ok) throw describeValidation(formatPhisSiteTransferPageScope(page), validated);
      await saveSitePageDraftRevision(site.id, validated.value, { createdByUserId: null, message, createOnly: true });
    }
    const scopes = await readSiteTransferPageScopesWithDb(pool, site.id);
    for (const [sourceId, identity] of plan.pagesCreated) {
      const scope = scopes.find((candidate) =>
        resolvePhisCmsAreaKey(candidate.areaId) === identity.area && candidate.path === identity.path);
      if (!scope) throw new Error(`page:${identity.area}${identity.path} was not created.`);
      pageMap.set(sourceId, scope.scopeId);
    }
  }

  // Area structures.
  if (wanted.has("structure")) {
    for (const [area, entry] of Object.entries(parts.structure?.areas ?? {})) {
      const scope = `area:${area}`;
      if (!writes.has(scope)) continue;
      const areaMask = resolvePhisCmsAreaMask(area);
      const tree = mapRefs(entry.tree);
      const content = mapRefs(entry.content);
      const save = async (body: Record<string, unknown>, draft: CmsDraftWriteState | null) => {
        const validated = validateCmsAreaPresetWriteInput({ ...body, area, ...(draft ? { draft } : {}) });
        if (!validated.ok) throw describeValidation(scope, validated);
        return saveSiteAreaDraftRevision(site.id, validated.value, { createdByUserId: null, message });
      };
      const readDraft = async () => {
        const open = await getSiteCurrentAreaDraft(site.id, { areaMask });
        return open ? open.draft : null;
      };
      let draft = await readDraft();
      let ids = await planInstanceIds(site, plan.sameOrigin, "area", tree, draft);
      if (ids.foreign.length > 0 && !draft) {
        await save({
          sourcePreset: tree.sourcePreset,
          ...(tree.preset !== undefined ? { preset: tree.preset } : {}),
          regions: [],
          overlays: [],
          layoutNodes: [],
          contentWidgets: [],
          controllerSettings: [],
        }, null);
        draft = await readDraft();
        ids = await planInstanceIds(site, plan.sameOrigin, "area", tree, draft);
      }
      const finalTree = replacePhisInstanceIds(tree, ids.idMap);
      const finalContent = mapContent(content, plan.assetMap, ids.idMap);
      const body = await inlineContent(site.id, finalTree, finalContent);
      const saved = await save(body, draft ? { ...draft, nextNodeSequence: ids.nextNodeSequence ?? draft.nextNodeSequence } : null);
      if (publish) {
        await publishSiteAreaRevision(site.id, {
          areaMask,
          sourcePreset: saved.sourcePreset,
          revisionId: saved.revisionId,
        }, { createdByUserId: null });
        collectPublishedContent(finalTree, finalContent);
      }
      record("structure", scope, saved.revisionId, publish);
    }
  }

  // Pages.
  for (const page of pages) {
    const scope = formatPhisSiteTransferPageScope(page);
    if (!writes.has(scope)) continue;
    const saved = await writePage(site, plan.sameOrigin, page, mapRefs(page.tree), mapRefs(page.content), plan.assetMap, message);
    if (publish) {
      await publishSitePageRevision(site.id, {
        areaMask: resolvePhisCmsAreaMask(page.area),
        address: saved.address,
        revisionId: saved.revisionId,
      }, { createdByUserId: null });
      collectPublishedContent(saved.tree, saved.content);
    }
    record("pages", scope, saved.revisionId, publish);
  }

  // Navigations, last of the trees: their items point at Pages.
  if (wanted.has("navigation")) {
    const navScopes = await readSiteTransferKeyedScopesWithDb(pool, site.id, "navigation");
    for (const [key, entry] of Object.entries(parts.navigation?.menus ?? {})) {
      const scope = `navigation:${key}`;
      if (!writes.has(scope)) continue;
      const overlay = mapRefs(entry.overlay);
      const readDraft = async () => {
        const open = await getSiteCurrentNavigationDraft(site.id, { key });
        return open ? { revisionId: open.revisionId, nextNodeSequence: open.nextNodeSequence } : null;
      };
      let draft = await readDraft();
      let ids = await planInstanceIds(site, plan.sameOrigin, "navigation", overlay, draft);
      if (ids.foreign.length > 0 && !draft) {
        const published = navScopes.find((candidate) => candidate.key === key)?.publishedNextNodeSequence ?? 1;
        await saveSiteNavigationDraftRevision(site.id, {
          key,
          overlay: { navKey: key, itemOverrides: [], customItems: [], tombstones: [] },
          nextNodeSequence: published,
        }, { createdByUserId: null });
        draft = await readDraft();
        ids = await planInstanceIds(site, plan.sameOrigin, "navigation", overlay, draft);
      }
      const finalOverlay = replacePhisInstanceIds(overlay, ids.idMap);
      // A Navigation checks every custom item's sequence against the Draft's, whichever Draft minted it.
      const nextNodeSequence = Math.max(
        ids.nextNodeSequence ?? draft?.nextNodeSequence ?? 1,
        readPhisMaxDraftSequence(collectPhisTreeDraftInstanceIds(finalOverlay, "navigation")) + 1,
      );
      const saved = await saveSiteNavigationDraftRevision(site.id, {
        key,
        overlay: finalOverlay,
        nextNodeSequence,
      }, { createdByUserId: null });
      if (publish) await publishSiteNavigationRevision(site.id, { key, revisionId: saved.revisionId });
      record("navigation", scope, saved.revisionId, publish);
    }
  }

  // The content of what was published goes live with it, where it was live on the source.
  if (publishedContent.length > 0) {
    const rows = await readSiteWidgetContentRowsWithDb(pool, site.id, publishedContent);
    for (const row of rows.values()) {
      if (row.currentVersionId != null && row.currentVersionId !== row.publishedVersionId) {
        const outcome = await publishSiteWidgetContent({ siteId: site.id, contentId: row.id, versionId: row.currentVersionId });
        if (!outcome.ok) throw new Error(`Content of Widget ${row.instanceId} could not be published (${outcome.reason}).`);
      }
    }
  }

  // Translations: added and updated, never deleted.
  let translationsWritten = 0;
  if (wanted.has("translations") && parts.translations) {
    for (const entry of parts.translations.entries) {
      const msgId = await ensureSiteMessageId(site.id, entry.msg, entry.ctx);
      for (const [locale, text] of Object.entries(entry.translations)) {
        if (!text.trim()) continue;
        if (await upsertSiteTranslationForSite({ siteId: site.id, msgId, locale, translation: text })) {
          translationsWritten += 1;
        }
      }
    }
    record("translations", "translations", null, false);
  }

  return { ...report, applied, translationsWritten };
}

/** One Page: its Working Draft (made first where ids need minting), its tree, its title and description. */
async function writePage(
  site: Site,
  sameOrigin: boolean,
  page: PhisSiteTransferPage,
  tree: Record<string, unknown>,
  content: PhisSiteTransferContent,
  assetMap: ReadonlyMap<number, number>,
  message: string,
) {
  const areaMask = resolvePhisCmsAreaMask(page.area);
  const preset = page.ownerModuleId != null && page.presetKey != null
    ? { ownerModuleId: page.ownerModuleId, presetKey: page.presetKey }
    : null;
  const address = preset
    ? { kind: "preset" as const, ...preset }
    : { kind: "path" as const, path: page.path! };
  const path = page.path ?? (typeof tree.path === "string" ? tree.path : "/");
  const scopeLabel = formatPhisSiteTransferPageScope(page);
  const readDraft = async () => (await getSiteCurrentPageDraft(site.id, { areaMask, address }))?.draft ?? null;
  const save = async (body: Record<string, unknown>, draft: CmsDraftWriteState | null) => {
    const validated = validateCmsPageWriteInput({
      ...body,
      area: page.area,
      path,
      sourcePreset: body.sourcePreset ?? null,
      ...(draft ? { draft } : {}),
    });
    if (!validated.ok) throw describeValidation(scopeLabel, validated);
    const withMeta = await applySitePageMetaPatch({
      siteId: site.id,
      sourceLocale: site.sourceLocale,
      pageInput: validated.value,
    });
    return saveSitePageDraftRevision(site.id, withMeta.value, { createdByUserId: null, message });
  };

  let draft = await readDraft();
  let ids = await planInstanceIds(site, sameOrigin, "page", tree, draft);
  if (ids.foreign.length > 0 && !draft) {
    await save({
      sourcePreset: tree.sourcePreset ?? null,
      page: {},
      overlays: [],
      layoutNodes: [],
      contentWidgets: [],
      controllerSettings: [],
    }, null);
    draft = await readDraft();
    ids = await planInstanceIds(site, sameOrigin, "page", tree, draft);
  }
  const finalTree = replacePhisInstanceIds(tree, ids.idMap);
  const finalContent = mapContent(content, assetMap, ids.idMap);
  const body = await inlineContent(site.id, finalTree, finalContent);
  const saved = await save(
    { ...body, pageMeta: { title: page.meta.title, description: page.meta.description } },
    draft ? { ...draft, nextNodeSequence: ids.nextNodeSequence ?? draft.nextNodeSequence } : null,
  );
  return { revisionId: saved.revisionId, address, tree: finalTree, content: finalContent };
}
