import { isPhiRecord } from "../helpers/record.ts";
import { normalizePhiTimeZone } from "../helpers/time-zone.ts";
import {
  listPhisSiteTransferParts,
  sortPhisJsonKeys,
  type PhisSiteTransferAssetIdentity,
  type PhisSiteTransferFile,
  type PhisSiteTransferPage,
  type PhisSiteTransferPart,
  type PhisSiteTransferParts,
} from "./format.ts";
import {
  collectPhisTransferReferences,
  collectPhisTreeDraftInstanceIds,
  readPhisDraftInstanceRevision,
  remapPhisTransferReferences,
} from "./references.ts";

/**
 * The second of the three steps of `phis site import`: what an import would do, decided from the file and
 * the target's state alone. Pure -- it reads nothing and writes nothing -- so the dry run and the import
 * are the same decision, and the dry run's `--json` is the answer a future Site route gives.
 *
 * An import is refused (`blockers`) for:
 * - a Module the file's trees run that no package the target is built with provides (named);
 * - a reference that cannot be mapped: an Asset with no copy, or several, on the target; a Site Page
 *   that neither exists there nor comes with the file (named, with where it is);
 * - a different Module package set (fingerprint), unless `ignoreModuleFingerprint`: the Server cannot
 *   parse a Widget's config, the Site's packages do, so trees from other packages are written unchecked;
 * - an open Working Draft the import would write over, unless `force`;
 * - settings the target cannot take: a time zone that is none, a locale outside the installation's
 *   `translation.supportedLocales` (as the Site's locale settings refuse it), an empty name or address;
 * - translations in a locale the target does not offer once the import is written;
 * - a tree the Builder's validation refuses (`invalid`, added by `validatePhisSiteImportTrees` in
 *   apply.ts, which the route runs on every plan, a dry run's included).
 *
 * The two overrides are separate on purpose. `force` is about people: it writes over somebody's unfinished
 * edit. `ignoreModuleFingerprint` is about packages: it writes trees whose Widget configs no Module of the
 * target has checked. Neither should come with the other by accident.
 */

/** The target as the plan needs it, read by `readPhisSiteImportTarget`. */
export type PhisSiteImportTarget = {
  siteKey: string;
  sourceLocale: string;
  /** Whether the file was read from this very Site (`origin`): a restore keeps the ids minted on it. */
  sameOrigin: boolean;
  /** The packages the target is built with, as the operator states them. */
  modulePackages: { fingerprint: string; packages: Array<{ name: string; spec: string }> };
  /** The locales the target offers now, and those the installation supports at all (`translation.supportedLocales`). */
  locales: { available: string[]; supported: string[] };
  /** The target's own published state for the parts being imported, in the file's shape. */
  current: PhisSiteTransferParts;
  /** The Assets on the target that carry a file name the file's references name. */
  assets: Array<{ id: number } & PhisSiteTransferAssetIdentity>;
  /** Every Page scope of the target. */
  pages: Array<{
    scopeId: number;
    area: string;
    path: string | null;
    ownerModuleId: string | null;
    presetKey: string | null;
    workingDraftRevisionId: number | null;
  }>;
  /** Open Working Drafts per scope label (`area:<key>`, `modules:<key>`, `page:…`, `navigation:<key>`, `theme:<key>`). */
  openDrafts: string[];
  /** Per scope label, the Draft revision ids in the file's tree whose ids the import keeps (`sameOrigin`). */
  ownedDraftRevisions: Record<string, number[]>;
};

export type PhisSiteImportAction = "create" | "update" | "unchanged";

/** The scope label of the switch of the live Theme (`theme.live`), planned only with `publish`. */
export const PHIS_SITE_IMPORT_LIVE_THEME_SCOPE = "live-theme";

export type PhisSiteImportUnresolved =
  | {
      kind: "asset";
      sourceId: number;
      identity: PhisSiteTransferAssetIdentity | null;
      reason: "missing" | "ambiguous" | "personal" | "unknown";
      candidates?: number[];
    }
  | {
      kind: "page";
      sourceId: number;
      identity: { area: string; path: string } | null;
      reason: "missing" | "unknown";
    };

/**
 * The plan as `--json` prints it and a future route answers it. Every field is always present; lists are
 * sorted. Stable from 0.15 on (CLI.md, "Site export and import").
 */
export type PhisSiteImportPlanReport = {
  site: string;
  parts: PhisSiteTransferPart[];
  dryRun: boolean;
  publish: boolean;
  force: boolean;
  ignoreModuleFingerprint: boolean;
  modulePackages: { file: string; target: string; matches: boolean };
  missingModules: string[];
  unresolved: PhisSiteImportUnresolved[];
  /** Scopes whose tree the Builder's validation refuses, with its words; sorted by scope. */
  invalid: Array<{ scope: string; error: string }>;
  openDrafts: string[];
  scopes: Array<{ part: PhisSiteTransferPart; scope: string; action: PhisSiteImportAction }>;
  translations: {
    messages: number;
    newMessages: number;
    newTranslations: number;
    changedTranslations: number;
  } | null;
  blockers: string[];
  ready: boolean;
};

export type PhisSiteImportPlan = {
  report: PhisSiteImportPlanReport;
  /** As in the target: whether ids minted on the file's Site keep their values. */
  sameOrigin: boolean;
  /** Asset ids of the file onto the target's. */
  assetMap: Map<number, number>;
  /** Site Page scope ids of the file onto the target's; a Page the import creates is added by the apply. */
  pageMap: Map<number, number>;
  /** Source Page scope ids that resolve to a Page this import creates, with its address. */
  pagesCreated: Map<number, { area: string; path: string }>;
  /** As in the target: per scope label, the Draft revisions named in the file whose ids the import keeps. */
  ownedDraftRevisions: Record<string, number[]>;
};

/** `pages` entries are addressed as `page:<area><path>` or `page:<area>@<module>#<preset>`. */
export function formatPhisSiteTransferPageScope(page: Pick<PhisSiteTransferPage, "area" | "path" | "ownerModuleId" | "presetKey">) {
  return page.path != null ? `page:${page.area}${page.path}` : `page:${page.area}@${page.ownerModuleId}#${page.presetKey}`;
}

/** The package a Module id, Widget type or preset owner belongs to: `@scope/name` or `name`. */
function readModulePackage(id: string) {
  const segments = id.split("/");
  if (id.startsWith("@")) return segments.length >= 3 ? `${segments[0]}/${segments[1]}` : null;
  return segments.length >= 2 ? segments[0]! : null;
}

/** Module ids the Server and every Site carry, whatever the operator installed. */
const CORE_MODULE_PACKAGE = "@phis/ui";

function collectModuleIds(parts: PhisSiteTransferParts) {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.includes("/")) ids.add(value);
  };
  for (const area of Object.values(parts.modules?.areas ?? {})) {
    const modules = isPhiRecord(area.config.modules) ? area.config.modules : {};
    if (Array.isArray(modules.runtimeModules)) modules.runtimeModules.forEach(add);
    if (Array.isArray(modules.seed)) {
      modules.seed.forEach((seed) => add(isPhiRecord(seed) ? seed.moduleId : null));
    }
    add(modules.authUiProviderModuleId);
  }
  const addTree = (tree: Record<string, unknown>) => {
    add(isPhiRecord(tree.sourcePreset) ? tree.sourcePreset.ownerModuleId : null);
    for (const list of [tree.layoutNodes, tree.contentWidgets]) {
      if (Array.isArray(list)) list.forEach((node) => add(isPhiRecord(node) ? node.widgetType : null));
    }
    if (Array.isArray(tree.controllerSettings)) {
      tree.controllerSettings.forEach((setting) => add(isPhiRecord(setting) ? setting.type : null));
    }
  };
  Object.values(parts.structure?.areas ?? {}).forEach((area) => addTree(area.tree));
  for (const page of parts.pages?.pages ?? []) {
    add(page.ownerModuleId);
    addTree(page.tree);
  }
  return ids;
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(sortPhisJsonKeys(left)) === JSON.stringify(sortPhisJsonKeys(right));
}

function resolveAsset(
  sourceId: number,
  identity: PhisSiteTransferAssetIdentity | undefined,
  target: PhisSiteImportTarget,
): { id: number } | PhisSiteImportUnresolved {
  if (!identity) return { kind: "asset", sourceId, identity: null, reason: "unknown" };
  if (identity.space === "user") return { kind: "asset", sourceId, identity, reason: "personal" };
  const candidates = target.assets.filter((asset) =>
    asset.space === identity.space && asset.folder === identity.folder && asset.name === identity.name);
  if (candidates.length === 1) return { id: candidates[0]!.id };
  if (candidates.length > 1 && identity.checksum) {
    const same = candidates.filter((asset) => asset.checksum === identity.checksum);
    if (same.length === 1) return { id: same[0]!.id };
  }
  return candidates.length === 0
    ? { kind: "asset", sourceId, identity, reason: "missing" }
    : { kind: "asset", sourceId, identity, reason: "ambiguous", candidates: candidates.map((asset) => asset.id).sort((a, b) => a - b) };
}

export function planPhisSiteImport(
  file: PhisSiteTransferFile,
  target: PhisSiteImportTarget,
  options: {
    parts: readonly PhisSiteTransferPart[];
    dryRun: boolean;
    publish: boolean;
    force: boolean;
    ignoreModuleFingerprint: boolean;
  },
): PhisSiteImportPlan {
  const held = new Set(listPhisSiteTransferParts(file));
  const missingParts = options.parts.filter((part) => !held.has(part));
  if (missingParts.length > 0) {
    throw new Error(`The file holds no ${missingParts.join(", ")} part; it holds ${[...held].join(", ") || "none"}.`);
  }
  const wanted = new Set(options.parts);
  const parts: PhisSiteTransferParts = Object.fromEntries(
    Object.entries(file.parts).filter(([name]) => wanted.has(name as PhisSiteTransferPart)),
  );
  const blockers: string[] = [];

  // Titles and content are stored in the Site's source language; the file's are in the source's.
  if (file.sourceLocale !== target.sourceLocale) {
    blockers.push(
      `The file's texts are in "${file.sourceLocale}", the target Site writes its sources in "${target.sourceLocale}".`,
    );
  }

  // Modules the trees run that no package of the target provides.
  const available = new Set([CORE_MODULE_PACKAGE, ...target.modulePackages.packages.map((entry) => entry.name)]);
  const missingModules = [...collectModuleIds(parts)]
    .filter((id) => {
      const pkg = readModulePackage(id);
      return pkg != null && !available.has(pkg);
    })
    .sort();
  if (missingModules.length > 0) {
    blockers.push(`The target is not built with the packages of ${missingModules.length} Module(s): ${missingModules.join(", ")}.`);
  }

  const matches = file.modulePackages.fingerprint === target.modulePackages.fingerprint;
  if (!matches && !options.ignoreModuleFingerprint) {
    blockers.push(
      "The target is built from a different Module package set than the source; the Server cannot check " +
      "Widget configs against it. Align the packages or import with --ignore-module-fingerprint.",
    );
  }

  // Settings and translations as the Site's own settings would take them.
  const supported = new Set(target.locales.supported);
  const offered = new Set([target.sourceLocale, ...target.locales.available]);
  if (parts.settings) {
    const incoming = parts.settings;
    if (!normalizePhiTimeZone(incoming.timeZone)) blockers.push(`settings: "${incoming.timeZone}" is not a time zone.`);
    if (!incoming.name.trim()) blockers.push("settings: the Site's name is empty.");
    if (!incoming.supportEmail.trim()) blockers.push("settings: the support address is empty.");
    const locales = [...new Set([incoming.defaultLocale, ...incoming.availableLocales])];
    const unsupported = locales.filter((locale) => !supported.has(locale)).sort();
    if (unsupported.length > 0) {
      blockers.push(
        `settings: ${unsupported.join(", ")} ${unsupported.length === 1 ? "is" : "are"} not among the installation's ` +
        `translation.supportedLocales (${[...supported].join(", ")}).`,
      );
    }
    locales.forEach((locale) => offered.add(locale));
  }
  if (parts.translations) {
    const foreign = [...new Set(parts.translations.entries.flatMap((entry) => Object.keys(entry.translations)))]
      .filter((locale) => locale !== target.sourceLocale && (!offered.has(locale) || !supported.has(locale)))
      .sort();
    if (foreign.length > 0) {
      blockers.push(
        `translations: the target does not offer ${foreign.join(", ")}; add the locale to the Site ` +
        "(phis site set, or the settings part) or leave the translations out.",
      );
    }
  }

  // References: Assets by Space, folder and name; Site Pages by Area and path.
  const found = { assetIds: new Set<number>(), pageScopeIds: new Set<number>() };
  const carriers: unknown[] = [
    parts.theme?.themes,
    parts.modules?.areas,
    parts.structure?.areas,
    parts.pages?.pages.map((page) => ({ tree: page.tree, content: page.content })),
    parts.navigation?.menus,
  ].filter((value) => value !== undefined);
  carriers.forEach((carrier) => collectPhisTransferReferences(carrier, found));
  for (const content of [
    ...Object.values(parts.structure?.areas ?? {}).map((area) => area.content),
    ...(parts.pages?.pages ?? []).map((page) => page.content),
  ]) {
    for (const entry of Object.values(content)) {
      if (entry.storage === "asset") found.assetIds.add(entry.value as number);
    }
  }

  const unresolved: PhisSiteImportUnresolved[] = [];
  const assetMap = new Map<number, number>();
  for (const sourceId of [...found.assetIds].sort((a, b) => a - b)) {
    const resolved = resolveAsset(sourceId, file.references.assets[String(sourceId)], target);
    if ("id" in resolved) assetMap.set(sourceId, resolved.id);
    else unresolved.push(resolved);
  }

  const pageMap = new Map<number, number>();
  const pagesCreated = new Map<number, { area: string; path: string }>();
  const importedPaths = new Set((parts.pages?.pages ?? [])
    .filter((page) => page.path != null)
    .map((page) => `${page.area}\u0000${page.path}`));
  for (const sourceId of [...found.pageScopeIds].sort((a, b) => a - b)) {
    const identity = file.references.pages[String(sourceId)];
    if (!identity) {
      unresolved.push({ kind: "page", sourceId, identity: null, reason: "unknown" });
      continue;
    }
    const existing = target.pages.find((page) => page.area === identity.area && page.path === identity.path);
    if (existing) {
      pageMap.set(sourceId, existing.scopeId);
    } else if (importedPaths.has(`${identity.area}\u0000${identity.path}`)) {
      pagesCreated.set(sourceId, identity);
    } else {
      unresolved.push({ kind: "page", sourceId, identity, reason: "missing" });
    }
  }
  if (unresolved.length > 0) {
    blockers.push(`${unresolved.length} reference(s) have no counterpart on the target; see unresolved.`);
  }

  // What each scope would become. A tree is compared after its references are mapped; one with
  // draft-origin ids the target scope does not own gets new ids and is therefore always written.
  const scopes: PhisSiteImportPlanReport["scopes"] = [];
  const unmappable = unresolved.length > 0;
  const mapForCompare = <T,>(value: T): T => {
    if (unmappable) return value;
    const pages = new Map(pageMap);
    for (const sourceId of pagesCreated.keys()) pages.set(sourceId, -sourceId);
    return remapPhisTransferReferences(value, { assets: assetMap, pages });
  };
  const hasForeignIds = (label: string, tree: Record<string, unknown>, domain: "area" | "page" | "navigation") => {
    const owned = new Set(target.ownedDraftRevisions[label] ?? []);
    return collectPhisTreeDraftInstanceIds(tree, domain)
      .some((id) => !owned.has(readPhisDraftInstanceRevision(id) ?? 0));
  };
  const decide = (exists: boolean, same: boolean): PhisSiteImportAction =>
    !exists ? "create" : same ? "unchanged" : "update";

  for (const [key, entry] of Object.entries(parts.theme?.themes ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const current = target.current.theme?.themes[key];
    scopes.push({ part: "theme", scope: `theme:${key}`, action: decide(Boolean(current), sameJson(mapForCompare(entry), current)) });
  }
  for (const [area, entry] of Object.entries(parts.modules?.areas ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const current = target.current.modules?.areas[area];
    scopes.push({ part: "modules", scope: `modules:${area}`, action: decide(Boolean(current), sameJson(mapForCompare(entry), current)) });
  }
  for (const [area, entry] of Object.entries(parts.structure?.areas ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const label = `area:${area}`;
    const current = target.current.structure?.areas[area];
    const same = !hasForeignIds(label, entry.tree, "area") && sameJson(mapForCompare(entry), current);
    scopes.push({ part: "structure", scope: label, action: decide(Boolean(current), same) });
  }
  for (const page of parts.pages?.pages ?? []) {
    const label = formatPhisSiteTransferPageScope(page);
    const current = target.current.pages?.pages.find((candidate) => formatPhisSiteTransferPageScope(candidate) === label);
    // A Page the target holds unpublished (a Draft only) exists all the same: it is updated, not created.
    const held = current != null || target.pages.some((scope) => scope.area === page.area && (page.path != null
      ? scope.path === page.path && scope.presetKey == null
      : scope.ownerModuleId === page.ownerModuleId && scope.presetKey === page.presetKey));
    const same = !hasForeignIds(label, page.tree, "page") && sameJson(mapForCompare(page), current);
    scopes.push({ part: "pages", scope: label, action: decide(held, same) });
  }
  for (const [key, entry] of Object.entries(parts.navigation?.menus ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const label = `navigation:${key}`;
    const current = target.current.navigation?.menus[key];
    const same = !hasForeignIds(label, entry.overlay, "navigation") && sameJson(mapForCompare(entry), current);
    scopes.push({ part: "navigation", scope: label, action: decide(Boolean(current), same) });
  }
  if (parts.settings) {
    const incoming = parts.settings;
    const current = target.current.settings;
    // Locales are only ever added: the settings are the same when the target already offers every one.
    const same = current != null
      && incoming.name === current.name
      && incoming.supportEmail === current.supportEmail
      && incoming.timeZone === current.timeZone
      && incoming.defaultLocale === current.defaultLocale
      && incoming.availableLocales.every((locale) => current.availableLocales.includes(locale));
    scopes.push({ part: "settings", scope: "settings", action: same ? "unchanged" : "update" });
  }

  // With publish the file's live Theme becomes the target's, through a publish of that Theme.
  const liveKey = parts.theme?.live ?? null;
  if (options.publish && liveKey != null) {
    const currentLive = target.current.theme?.live ?? null;
    const themeWritten = scopes.some((scope) => scope.scope === `theme:${liveKey}` && scope.action !== "unchanged");
    scopes.push({
      part: "theme",
      scope: PHIS_SITE_IMPORT_LIVE_THEME_SCOPE,
      action: currentLive === liveKey && !themeWritten ? "unchanged" : currentLive == null ? "create" : "update",
    });
  }

  // The Working Drafts the written scopes would replace; a live switch publishes its Theme's.
  const written = new Set(scopes.filter((scope) => scope.action !== "unchanged").map((scope) =>
    scope.scope === PHIS_SITE_IMPORT_LIVE_THEME_SCOPE ? `theme:${liveKey}` : scope.scope));
  const openDrafts = target.openDrafts.filter((label) => written.has(label)).sort();
  if (openDrafts.length > 0 && !options.force) {
    blockers.push(
      `${openDrafts.length} scope(s) have an open Working Draft the import would replace: ${openDrafts.join(", ")}. ` +
      "Publish or discard them in the Builder first, or import with --force.",
    );
  }

  let translations: PhisSiteImportPlanReport["translations"] = null;
  if (parts.translations) {
    const existing = new Map((target.current.translations?.entries ?? [])
      .map((entry) => [`${entry.ctx}\u0000${entry.msg}`, entry.translations]));
    translations = { messages: parts.translations.entries.length, newMessages: 0, newTranslations: 0, changedTranslations: 0 };
    for (const entry of parts.translations.entries) {
      const current = existing.get(`${entry.ctx}\u0000${entry.msg}`);
      if (!current) translations.newMessages += 1;
      for (const [locale, text] of Object.entries(entry.translations)) {
        const held = current?.[locale];
        if (held === undefined) translations.newTranslations += 1;
        else if (held !== text.trim()) translations.changedTranslations += 1;
      }
    }
  }

  return {
    report: {
      site: target.siteKey,
      parts: [...options.parts],
      dryRun: options.dryRun,
      publish: options.publish,
      force: options.force,
      ignoreModuleFingerprint: options.ignoreModuleFingerprint,
      modulePackages: { file: file.modulePackages.fingerprint, target: target.modulePackages.fingerprint, matches },
      missingModules,
      unresolved,
      invalid: [],
      openDrafts,
      scopes,
      translations,
      blockers,
      ready: blockers.length === 0,
    },
    sameOrigin: target.sameOrigin,
    assetMap,
    pageMap,
    pagesCreated,
    ownedDraftRevisions: target.ownedDraftRevisions,
  };
}
