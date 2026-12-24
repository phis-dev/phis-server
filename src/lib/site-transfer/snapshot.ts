import "server-only";

import type { PoolClient } from "pg";

import {
  findSiteTransferAssetsByNameWithDb,
  readSiteTransferPlacedContentWithDb,
  readSiteTransferAreaScopesWithDb,
  readSiteTransferAssetIdentitiesWithDb,
  readSiteTransferKeyedScopesWithDb,
  readSiteTransferLiveThemeWithDb,
  readSiteTransferMessagesWithDb,
  readSiteTransferPageScopesWithDb,
  readSiteTransferContentWithDb,
  readSiteTransferOriginSourceWithDb,
  readSiteTransferSiteRevisionIdsWithDb,
  readSiteTransferSettingsWithDb,
  readSiteTransferTranslationsWithDb,
  withSiteTransferSnapshotRead,
} from "@/db/site-transfer";
import { readStoredSiteWidgetContentPlace } from "@/db/site-content-places";
import { getSiteWidgetContentStorage, SITE_WIDGET_CONTENT_TYPES } from "@/db/site-widget-content";
import { isPresetWidgetInstance } from "@/db/site-widget-content-sweep.mts";
import { isPhisCmsAreaKey, resolvePhisCmsAreaKey } from "@/lib/constants/cms-areas";
import { isPhiRecord, toPhiRecord } from "@/lib/helpers/record";
import { getConfiguredTranslationSupportedLocalesSync } from "@/lib/translation-locale-options";
import {
  computePhisSiteTransferOrigin,
  sortPhisJsonKeys,
  PHIS_SITE_TRANSFER_FORMAT,
  PHIS_SITE_TRANSFER_VERSION,
  type PhisSiteTransferContent,
  type PhisSiteTransferContentValue,
  type PhisSiteTransferFile,
  type PhisSiteTransferModulePackages,
  type PhisSiteTransferPage,
  type PhisSiteTransferPart,
  type PhisSiteTransferParts,
  type PhisSiteTransferReferences,
  type PhisSiteTransferAreaContent,
  type PhisSiteTransferPageContent,
  type PhisSiteTransferScopeName,
  buildPhisModulePackages,
  formatPhisSiteTransferPageScope,
} from "@phis/contracts/site-transfer";
import type { PhisSiteImportTarget } from "@/lib/site-transfer/plan";
import {
  collectPhisTransferPartReferences,
  collectPhisTreeDraftInstanceIds,
  readPhisDraftInstanceRevision,
} from "@/lib/site-transfer/references";

type DbQueryable = Pick<PoolClient, "query">;

type ContentStorage = PhisSiteTransferContentValue["storage"];

function isContentStorage(value: unknown): value is ContentStorage {
  return value === "text" || value === "html" || value === "markdown" || value === "asset";
}

/** The Widgets of a tree that are bound to content, with how each stores it. */
export function readPhisTreeContentBindings(tree: Record<string, unknown>) {
  const widgets = Array.isArray(tree.contentWidgets) ? tree.contentWidgets : [];
  return widgets.flatMap((widget) => {
    if (!isPhiRecord(widget) || typeof widget.id !== "string") return [];
    const binding = widget.contentBinding;
    if (!isPhiRecord(binding) || !isContentStorage(binding.storage) || typeof binding.sourceField !== "string") {
      return [];
    }
    return [{ instanceId: widget.id, storage: binding.storage, sourceField: binding.sourceField }];
  });
}

async function readContent(db: DbQueryable, siteId: number, tree: Record<string, unknown>) {
  const bindings = readPhisTreeContentBindings(tree);
  const values = await readSiteTransferContentWithDb(db, siteId, bindings);
  const content: PhisSiteTransferContent = {};
  for (const binding of bindings) {
    const held = values.get(binding.instanceId);
    if (held !== undefined) {
      content[binding.instanceId] = {
        storage: binding.storage,
        value: held.value,
        published: held.published,
        ...(held.withdrawn ? { withdrawn: true as const } : {}),
      };
    }
  }
  return content;
}

/**
 * The content of these instances as a transfer carries it (`null`: every one filed under a Module's Page or an
 * Area), each with where it is shown. A row without a value for its storage is left out.
 */
export async function readPhisPlacedContent(db: DbQueryable, siteId: number, instanceIds: readonly string[] | null) {
  const rows = await readSiteTransferPlacedContentWithDb(db, siteId, SITE_WIDGET_CONTENT_TYPES, instanceIds);
  return rows.flatMap((row) => {
    const storage = getSiteWidgetContentStorage(row.type);
    if (storage == null) return [];
    const value = storage === "asset" ? row.assetId : row.texts[storage] ?? null;
    if (storage !== "asset" && value == null) return [];
    const entry: PhisSiteTransferContentValue = {
      storage,
      value,
      published: row.published,
      ...(row.withdrawn ? { withdrawn: true as const } : {}),
    };
    return [{ instanceId: row.instanceId, place: readStoredSiteWidgetContentPlace(row.meta), entry }];
  });
}

/**
 * The content that hangs on no tree of the file (`bound` holds the instances its trees bind): what was written
 * for a preset node, whose id is the same on every Site, filed under a Module's Page or under an Area. Content
 * of a Site's own nodes without a published tree is not carried: its id means nothing without the tree.
 */
async function readStandaloneContent(
  db: DbQueryable,
  siteId: number,
  bound: ReadonlySet<string>,
) {
  const pages: PhisSiteTransferPageContent[] = [];
  const areas: PhisSiteTransferAreaContent[] = [];
  for (const { instanceId, place, entry } of await readPhisPlacedContent(db, siteId, null)) {
    if (!place || bound.has(instanceId) || !isPresetWidgetInstance(instanceId) || !isPhisCmsAreaKey(place.area)) continue;
    if (place.scope === "area") {
      areas.push({ instanceId, area: place.area, ...entry });
    } else if (place.ownerModuleId && place.presetKey) {
      pages.push({
        instanceId,
        area: place.area,
        ownerModuleId: place.ownerModuleId,
        presetKey: place.presetKey,
        ...entry,
      });
    }
  }
  const byInstance = (left: { instanceId: string }, right: { instanceId: string }) =>
    left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0;
  return { pages: pages.sort(byInstance), areas: areas.sort(byInstance) };
}

function withoutKeys(record: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

/**
 * What a Page tree says that only means something on its own Site, taken out: the scope id (`page.id`)
 * and the message ids of title and description, which travel as `meta` text instead. Area and a Site
 * Page's path are the entry's own fields; a Module Page's override keeps the route path it was saved
 * with in its tree, because its address is the preset and not the path.
 */
function toPortablePageTree(tree: Record<string, unknown>, preset: boolean) {
  const page = withoutKeys(toPhiRecord(tree.page), ["id", "titleMsgId", "descriptionMsgId"]);
  return { ...withoutKeys(tree, preset ? ["area", "areaMask", "draft"] : ["area", "areaMask", "path", "draft"]), page };
}

function comparePages(left: PhisSiteTransferPage, right: PhisSiteTransferPage) {
  const key = (page: PhisSiteTransferPage) =>
    `${page.area}\u0000${page.path ?? ""}\u0000${page.ownerModuleId ?? ""}\u0000${page.presetKey ?? ""}`;
  return key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;
}

/**
 * Reads a Site's published Builder state as a transfer file (`format.ts`): the first of the three steps,
 * and the only one that reads nothing but the source.
 *
 * Published state only. A Working Draft is somebody's unfinished edit; a tombstoned Page is gone; a Page
 * that was never published does not exist for a visitor. `modulePackages` are the packages of the releases
 * the Site runs, as its hosts reported them (`phis.site_builds`), and go into the file as they are.
 */
export async function readPhisSiteSnapshot(
  db: DbQueryable,
  site: { id: number; sourceLocale: string },
  parts: readonly PhisSiteTransferPart[],
  modulePackages: PhisSiteTransferModulePackages,
): Promise<PhisSiteTransferFile> {
  const wanted = new Set(parts);
  const snapshot: PhisSiteTransferParts = {};

  if (wanted.has("settings")) {
    const settings = await readSiteTransferSettingsWithDb(db, site.id);
    if (!settings) throw new Error("The Site no longer exists.");
    snapshot.settings = {
      version: 1,
      ...settings,
      availableLocales: [...new Set(settings.availableLocales)].sort(),
    };
  }

  if (wanted.has("theme")) {
    const themes: NonNullable<PhisSiteTransferParts["theme"]>["themes"] = {};
    for (const scope of await readSiteTransferKeyedScopesWithDb(db, site.id, "theme")) {
      if (!scope.publishedTree) continue;
      themes[scope.key] = {
        label: typeof scope.publishedTree.label === "string" ? scope.publishedTree.label : null,
        theme: toPhiRecord(scope.publishedTree.theme),
      };
    }
    /*
     * The Site keeps what it shows, not which stored Theme it came from: every publish of a Theme writes
     * `sites.theme`. The live one is therefore the stored Theme whose published Theme is that value; two
     * stored Themes alike to the byte show the same, and the first by key stands for both.
     */
    const shown = JSON.stringify(sortPhisJsonKeys(await readSiteTransferLiveThemeWithDb(db, site.id) ?? {}));
    const live = Object.keys(themes).sort()
      .find((key) => JSON.stringify(sortPhisJsonKeys(themes[key]!.theme)) === shown) ?? null;
    snapshot.theme = { version: 1, themes, live };
  }

  if (wanted.has("modules") || wanted.has("structure")) {
    const scopes = await readSiteTransferAreaScopesWithDb(db, site.id);
    if (wanted.has("modules")) {
      const areas: NonNullable<PhisSiteTransferParts["modules"]>["areas"] = {};
      for (const scope of scopes) {
        if (!scope.publishedModulesTree) continue;
        areas[resolvePhisCmsAreaKey(scope.areaId)] = {
          config: toPhiRecord(toPhiRecord(scope.publishedModulesTree.preset).config),
        };
      }
      snapshot.modules = { version: 1, areas };
    }
    if (wanted.has("structure")) {
      const areas: NonNullable<PhisSiteTransferParts["structure"]>["areas"] = {};
      for (const scope of scopes) {
        if (!scope.publishedTree) continue;
        areas[resolvePhisCmsAreaKey(scope.areaId)] = {
          tree: withoutKeys(scope.publishedTree, ["area", "areaMask", "draft"]),
          content: await readContent(db, site.id, scope.publishedTree),
        };
      }
      snapshot.structure = { version: 2, areas, contents: [] };
    }
  }

  if (wanted.has("pages")) {
    const pages: PhisSiteTransferPage[] = [];
    const scopes = (await readSiteTransferPageScopesWithDb(db, site.id))
      .filter((scope) => scope.publishedTree && !scope.tombstoned);
    const messageIds = scopes.flatMap((scope) => {
      const page = toPhiRecord(scope.publishedTree!.page);
      return [page.titleMsgId, page.descriptionMsgId].filter((id): id is number => Number.isInteger(id));
    });
    const messages = await readSiteTransferMessagesWithDb(db, site.id, messageIds);
    for (const scope of scopes) {
      const tree = scope.publishedTree!;
      const page = toPhiRecord(tree.page);
      const preset = scope.ownerModuleId != null && scope.presetKey != null;
      if (!preset && scope.path == null) continue;
      pages.push({
        area: resolvePhisCmsAreaKey(scope.areaId),
        path: preset ? null : scope.path,
        ownerModuleId: preset ? scope.ownerModuleId : null,
        presetKey: preset ? scope.presetKey : null,
        meta: {
          title: Number.isInteger(page.titleMsgId) ? messages.get(page.titleMsgId as number) ?? null : null,
          description: Number.isInteger(page.descriptionMsgId)
            ? messages.get(page.descriptionMsgId as number) ?? null
            : null,
        },
        tree: toPortablePageTree(tree, preset),
        content: await readContent(db, site.id, tree),
      });
    }
    snapshot.pages = { version: 2, pages: pages.sort(comparePages), contents: [] };
  }

  if (snapshot.structure || snapshot.pages) {
    const bound = new Set([
      ...Object.values(snapshot.structure?.areas ?? {}).map((area) => area.tree),
      ...(snapshot.pages?.pages ?? []).map((page) => page.tree),
    ].flatMap((tree) => readPhisTreeContentBindings(tree).map((binding) => binding.instanceId)));
    const standalone = await readStandaloneContent(db, site.id, bound);
    if (snapshot.structure) snapshot.structure.contents = standalone.areas;
    if (snapshot.pages) snapshot.pages.contents = standalone.pages;
  }

  if (wanted.has("navigation")) {
    const menus: NonNullable<PhisSiteTransferParts["navigation"]>["menus"] = {};
    for (const scope of await readSiteTransferKeyedScopesWithDb(db, site.id, "navigation")) {
      if (!scope.publishedTree) continue;
      menus[scope.key] = { overlay: scope.publishedTree };
    }
    snapshot.navigation = { version: 1, menus };
  }

  if (wanted.has("translations")) {
    const entries = (await readSiteTransferTranslationsWithDb(db, site.id))
      .sort((left, right) => (left.ctx < right.ctx ? -1 : left.ctx > right.ctx ? 1 : left.msg < right.msg ? -1 : left.msg > right.msg ? 1 : 0));
    snapshot.translations = { version: 1, entries };
  }

  const originSource = await readSiteTransferOriginSourceWithDb(db, site.id);
  if (!originSource) throw new Error("The Site no longer exists.");
  return {
    format: PHIS_SITE_TRANSFER_FORMAT,
    version: PHIS_SITE_TRANSFER_VERSION,
    origin: computePhisSiteTransferOrigin(originSource),
    sourceLocale: site.sourceLocale,
    modulePackages,
    references: await readPhisSiteTransferReferences(db, site.id, snapshot),
    parts: snapshot,
  };
}

/**
 * `readPhisSiteSnapshot` from one consistent snapshot of the database (read-only REPEATABLE READ), as the
 * export route reads it: a publish landing midway cannot tear the file.
 */
export async function readPhisSiteSnapshotConsistently(
  site: { id: number; sourceLocale: string },
  parts: readonly PhisSiteTransferPart[],
  modulePackages: PhisSiteTransferModulePackages,
) {
  return withSiteTransferSnapshotRead((db) => readPhisSiteSnapshot(db, site, parts, modulePackages));
}

async function readPhisSiteTransferReferences(
  db: DbQueryable,
  siteId: number,
  parts: PhisSiteTransferParts,
): Promise<PhisSiteTransferReferences> {
  const found = collectPhisTransferPartReferences(parts);

  const assets: PhisSiteTransferReferences["assets"] = {};
  for (const row of await readSiteTransferAssetIdentitiesWithDb(db, siteId, [...found.assetIds])) {
    assets[String(row.id)] = { space: row.space, folder: row.folder, name: row.name, checksum: row.checksum };
  }
  const pages: PhisSiteTransferReferences["pages"] = {};
  if (found.pageScopeIds.size > 0) {
    for (const scope of await readSiteTransferPageScopesWithDb(db, siteId)) {
      if (found.pageScopeIds.has(scope.scopeId) && scope.path != null) {
        pages[String(scope.scopeId)] = { area: resolvePhisCmsAreaKey(scope.areaId), path: scope.path };
      }
    }
  }
  return { assets, pages };
}

/**
 * The Draft revisions whose ids an import keeps. From another Site, none. From this Site, every one for a
 * Page or an Area -- the ids were minted here, and a revision pruned from the history since does not make
 * them any less unique -- but for a Navigation only those still among its revisions, because a Navigation
 * save refuses a custom item minted under a revision it does not hold.
 */
export async function readPhisKeptDraftRevisions(
  db: DbQueryable,
  siteId: number,
  sameOrigin: boolean,
  kind: "area" | "page" | "navigation",
  revisionIds: readonly number[],
) {
  if (!sameOrigin) return new Set<number>();
  if (kind !== "navigation") return new Set(revisionIds);
  return readSiteTransferSiteRevisionIdsWithDb(db, kind, siteId, revisionIds);
}

function readDraftRevisionIds(tree: Record<string, unknown>, domain: "area" | "page" | "navigation") {
  return [...new Set(collectPhisTreeDraftInstanceIds(tree, domain)
    .map(readPhisDraftInstanceRevision)
    .filter((id): id is number => id != null))];
}

/** `readPhisSiteImportTarget` from one consistent snapshot, as the import route reads it. */
export async function readPhisSiteImportTargetConsistently(
  site: { id: number; key: string; sourceLocale: string },
  file: PhisSiteTransferFile,
  parts: readonly PhisSiteTransferPart[],
  modulePackages: PhisSiteTransferModulePackages | null,
) {
  return withSiteTransferSnapshotRead((db) => readPhisSiteImportTarget(db, site, file, parts, modulePackages));
}

/**
 * The target of an import as `planPhisSiteImport` needs it: its own published state for the same parts
 * (in the file's shape, so the plan compares like with like), the Assets that could be the file's, its
 * Page scopes, its open Working Drafts, and which Draft revisions named in the file's trees are its own.
 */
export async function readPhisSiteImportTarget(
  db: DbQueryable,
  site: { id: number; key: string; sourceLocale: string },
  file: PhisSiteTransferFile,
  parts: readonly PhisSiteTransferPart[],
  modulePackages: PhisSiteTransferModulePackages | null,
): Promise<PhisSiteImportTarget> {
  const self = await readPhisSiteSnapshot(db, site, parts, modulePackages ?? buildPhisModulePackages([]));
  const current = self.parts;
  const sameOrigin = self.origin === file.origin;
  const names = Object.values(file.references.assets).map((asset) => asset.name);
  const assets = (await findSiteTransferAssetsByNameWithDb(db, site.id, names))
    .map((row) => ({ id: row.id, space: row.space, folder: row.folder, name: row.name, checksum: row.checksum }));

  const settings = await readSiteTransferSettingsWithDb(db, site.id);
  if (!settings) throw new Error("The Site no longer exists.");
  const pageScopes = await readSiteTransferPageScopesWithDb(db, site.id);
  const areaScopes = await readSiteTransferAreaScopesWithDb(db, site.id);
  const navScopes = await readSiteTransferKeyedScopesWithDb(db, site.id, "navigation");
  const themeScopes = await readSiteTransferKeyedScopesWithDb(db, site.id, "theme");

  const pageLabel = (scope: (typeof pageScopes)[number]) => formatPhisSiteTransferPageScope({
    area: resolvePhisCmsAreaKey(scope.areaId),
    path: scope.ownerModuleId != null && scope.presetKey != null ? null : scope.path,
    ownerModuleId: scope.ownerModuleId,
    presetKey: scope.presetKey,
  });
  const openDrafts: PhisSiteTransferScopeName[] = [
    ...areaScopes.flatMap((scope): PhisSiteTransferScopeName[] => [
      ...(scope.workingDraftRevisionId != null ? [`structure:${resolvePhisCmsAreaKey(scope.areaId)}` as const] : []),
      ...(scope.workingModuleDraftRevisionId != null ? [`modules:${resolvePhisCmsAreaKey(scope.areaId)}` as const] : []),
    ]),
    ...pageScopes.filter((scope) => scope.workingDraftRevisionId != null).map(pageLabel),
    ...navScopes.filter((scope) => scope.workingDraftRevisionId != null)
      .map((scope): PhisSiteTransferScopeName => `navigation:${scope.key}`),
    ...themeScopes.filter((scope) => scope.workingDraftRevisionId != null)
      .map((scope): PhisSiteTransferScopeName => `theme:${scope.key}`),
  ].sort();

  // Into the Site the file came from, ids minted on it keep their values; anywhere else none does.
  const ownedDraftRevisions: Record<string, number[]> = {};
  const own = async (label: string, kind: "area" | "page" | "navigation", tree: Record<string, unknown>) => {
    const owned = await readPhisKeptDraftRevisions(db, site.id, sameOrigin, kind, readDraftRevisionIds(tree, kind));
    ownedDraftRevisions[label] = [...owned].sort((a, b) => a - b);
  };
  if (parts.includes("structure")) {
    for (const [area, entry] of Object.entries(file.parts.structure?.areas ?? {})) {
      await own(`structure:${area}`, "area", entry.tree);
    }
  }
  if (parts.includes("pages")) {
    for (const page of file.parts.pages?.pages ?? []) {
      await own(formatPhisSiteTransferPageScope(page), "page", page.tree);
    }
  }
  if (parts.includes("navigation")) {
    for (const [key, entry] of Object.entries(file.parts.navigation?.menus ?? {})) {
      await own(`navigation:${key}`, "navigation", entry.overlay);
    }
  }

  // What the target holds for the file's contents without a tree, wherever it shows them.
  const standaloneIds = [
    ...(parts.includes("structure") ? file.parts.structure?.contents ?? [] : []),
    ...(parts.includes("pages") ? file.parts.pages?.contents ?? [] : []),
  ].map((entry) => entry.instanceId);
  const heldContents = new Map((await readPhisPlacedContent(db, site.id, standaloneIds))
    .map((row) => [row.instanceId, row.entry]));

  return {
    siteKey: site.key,
    sourceLocale: site.sourceLocale,
    sameOrigin,
    modulePackages,
    locales: { available: [...settings.availableLocales].sort(), supported: [...getConfiguredTranslationSupportedLocalesSync()].sort() },
    current,
    assets,
    pages: pageScopes.map((scope) => ({
      scopeId: scope.scopeId,
      area: resolvePhisCmsAreaKey(scope.areaId),
      path: scope.path,
      ownerModuleId: scope.ownerModuleId,
      presetKey: scope.presetKey,
      workingDraftRevisionId: scope.workingDraftRevisionId,
    })),
    openDrafts,
    ownedDraftRevisions,
    heldContents,
  };
}
