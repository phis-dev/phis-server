import { isPhiRecord } from "../helpers/record.ts";
import { sanitizePhiPersistedHtml } from "../html.ts";
import { resolvePhiOfferableLocale } from "../locale.ts";
import { normalizePhiTimeZone } from "../helpers/time-zone.ts";
import { hasPhiControlCharacters } from "../helpers/control-characters.ts";
import { PHI_SITE_NAME_CONTROL_CHARACTERS } from "../helpers/site-name.ts";
import {
  formatPhisSiteTransferContentScope,
  formatPhisSiteTransferPageScope,
  computePhisModulePackagesFingerprint,
  listPhisSiteTransferParts,
  sortPhisJsonKeys,
  type PhisSiteImportAction,
  type PhisSiteImportPlanReport,
  type PhisSiteImportUnresolved,
  type PhisSiteTransferAreaContent,
  type PhisSiteTransferPageContent,
  type PhisSiteTransferAssetIdentity,
  type PhisSiteTransferContentValue,
  type PhisSiteTransferFile,
  type PhisSiteTransferModulePackages,
  type PhisSiteTransferPart,
  type PhisSiteTransferParts,
  type PhisSiteTransferScopeName,
} from "@phis/contracts/site-transfer";
import {
  collectPhisTransferPartReferences,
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
 * A Widget's value is written only where the file's differs from what the target would export for it
 * (`holdsPhisTransferValue`); where it is the same, the target's unpublished edit of that Widget stays.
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
  /** The packages the releases the target runs are built with, as its hosts reported them; null where none has. */
  modulePackages: PhisSiteTransferModulePackages | null;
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
  /** The scopes with an open Working Draft, by the names `--only` takes (`structure:<area>`, `pages:…`). */
  openDrafts: PhisSiteTransferScopeName[];
  /** Per scope label, the Draft revision ids in the file's tree whose ids the import keeps (`sameOrigin`). */
  ownedDraftRevisions: Record<string, number[]>;
  /** What the target holds for the instances of the file's contents without a tree. */
  heldContents: ReadonlyMap<string, PhisSiteTransferContentValue>;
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
  (parts.pages?.contents ?? []).forEach((entry) => add(entry.ownerModuleId));
  return ids;
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(sortPhisJsonKeys(left)) === JSON.stringify(sortPhisJsonKeys(right));
}

/** A value as a content write stores it, which is the form an export carries. */
function toStoredValue(entry: Pick<PhisSiteTransferContentValue, "storage" | "value">) {
  const { storage, value } = entry;
  if (typeof value !== "string") return value;
  return storage === "html" ? sanitizePhiPersistedHtml(value, { allowInternalReferences: true }) : value.trim();
}

/**
 * Whether the target already shows this value: what it would export for the Widget (published, else current)
 * is what the file's value would be stored as. Then nothing is written for that Widget.
 */
export function holdsPhisTransferValue(
  held: PhisSiteTransferContentValue | undefined,
  entry: Pick<PhisSiteTransferContentValue, "storage" | "value">,
) {
  return held != null && held.storage === entry.storage && held.value === toStoredValue(entry);
}

/**
 * A tree's scope as it would be written, so that only a real difference counts: its values in the stored form,
 * and no bound field in a Widget's config where `content` holds the Widget's value -- the write takes it from
 * there and never from the config.
 */
function withStoredValues<T extends { tree: Record<string, unknown>; content: Record<string, PhisSiteTransferContentValue> }>(
  scope: T,
): T {
  const widgets = scope.tree.contentWidgets;
  return {
    ...scope,
    tree: !Array.isArray(widgets) ? scope.tree : {
      ...scope.tree,
      contentWidgets: widgets.map((widget: unknown) => {
        if (!isPhiRecord(widget) || typeof widget.id !== "string" || !scope.content[widget.id]) return widget;
        const binding = widget.contentBinding;
        if (!isPhiRecord(binding) || typeof binding.sourceField !== "string" || !isPhiRecord(widget.config)) return widget;
        const { [binding.sourceField]: _value, ...config } = widget.config;
        return { ...widget, config };
      }),
    },
    content: Object.fromEntries(Object.entries(scope.content).map(([instanceId, entry]) =>
      [instanceId, { ...entry, value: toStoredValue(entry) }])),
  };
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

  // Modules the trees run that no package of the target provides. Unknown without a build report, which only
  // `ignoreModuleFingerprint` lets an import past (the route refuses it otherwise).
  const targetPackages = target.modulePackages;
  const available = new Set([CORE_MODULE_PACKAGE, ...(targetPackages?.packages.map((entry) => entry.name) ?? [])]);
  const missingModules = (targetPackages ? [...collectModuleIds(parts)] : [])
    .filter((id) => {
      const pkg = readModulePackage(id);
      return pkg != null && !available.has(pkg);
    })
    .sort();
  if (missingModules.length > 0) {
    blockers.push(`The target is not built with the packages of ${missingModules.length} Module(s): ${missingModules.join(", ")}.`);
  }

  const targetFingerprint = targetPackages?.fingerprint ?? computePhisModulePackagesFingerprint([]);
  const matches = targetPackages != null && file.modulePackages.fingerprint === targetFingerprint;
  if (!matches && !options.ignoreModuleFingerprint) {
    blockers.push(
      "The target is built from a different Module package set than the source; the Server cannot check " +
      "Widget configs against it. Align the packages or import with --ignore-module-fingerprint.",
    );
  }

  // Settings and translations as the Site's own settings would take them.
  const supported = (locale: string) => Boolean(resolvePhiOfferableLocale(locale, target.locales.supported));
  const offered = new Set([target.sourceLocale, ...target.locales.available]);
  if (parts.settings) {
    const incoming = parts.settings;
    if (!normalizePhiTimeZone(incoming.timeZone)) blockers.push(`settings: "${incoming.timeZone}" is not a time zone.`);
    if (!incoming.name.trim()) blockers.push("settings: the Site's name is empty.");
    else if (hasPhiControlCharacters(incoming.name.trim())) blockers.push(`settings: ${PHI_SITE_NAME_CONTROL_CHARACTERS}`);
    if (!incoming.supportEmail.trim()) blockers.push("settings: the support address is empty.");
    const locales = [...new Set([incoming.defaultLocale, ...incoming.availableLocales])];
    const unsupported = locales.filter((locale) => !supported(locale)).sort();
    if (unsupported.length > 0) {
      blockers.push(
        `settings: ${unsupported.join(", ")} ${unsupported.length === 1 ? "is" : "are"} not among the installation's ` +
        `translation.supportedLocales (${target.locales.supported.join(", ")}).`,
      );
    }
    locales.forEach((locale) => offered.add(locale));
  }
  if (parts.translations) {
    const foreign = [...new Set(parts.translations.entries.flatMap((entry) => Object.keys(entry.translations)))]
      .filter((locale) => locale !== target.sourceLocale && (!offered.has(locale) || !supported(locale)))
      .sort();
    if (foreign.length > 0) {
      blockers.push(
        `translations: the target does not offer ${foreign.join(", ")}; add the locale to the Site ` +
        "(phis site set, or the settings part) or leave the translations out.",
      );
    }
  }

  // References: Assets by Space, folder and name; Site Pages by Area and path.
  const found = collectPhisTransferPartReferences(parts);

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
    const label = `structure:${area}` as const;
    const current = target.current.structure?.areas[area];
    const same = !hasForeignIds(label, entry.tree, "area") && sameJson(withStoredValues(mapForCompare(entry)), current);
    scopes.push({ part: "structure", scope: label, action: decide(Boolean(current), same) });
  }
  for (const page of parts.pages?.pages ?? []) {
    const label = formatPhisSiteTransferPageScope(page);
    const current = target.current.pages?.pages.find((candidate) => formatPhisSiteTransferPageScope(candidate) === label);
    // A Page the target holds unpublished (a Draft only) exists all the same: it is updated, not created.
    const held = current != null || target.pages.some((scope) => scope.area === page.area && (page.path != null
      ? scope.path === page.path && scope.presetKey == null
      : scope.ownerModuleId === page.ownerModuleId && scope.presetKey === page.presetKey));
    const same = !hasForeignIds(label, page.tree, "page") && sameJson(withStoredValues(mapForCompare(page)), current);
    scopes.push({ part: "pages", scope: label, action: decide(held, same) });
  }
  for (const [key, entry] of Object.entries(parts.navigation?.menus ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const label = `navigation:${key}` as const;
    const current = target.current.navigation?.menus[key];
    const same = !hasForeignIds(label, entry.overlay, "navigation") && sameJson(mapForCompare(entry), current);
    scopes.push({ part: "navigation", scope: label, action: decide(Boolean(current), same) });
  }
  // Content without a tree: a preset node's id is the same everywhere, so it is compared and written as it is.
  const contents: PhisSiteImportPlanReport["contents"] = [];
  const standalone: Array<PhisSiteTransferAreaContent | PhisSiteTransferPageContent> = [
    ...(parts.structure?.contents ?? []),
    ...(parts.pages?.contents ?? []),
  ];
  for (const entry of standalone) {
    const scope = formatPhisSiteTransferContentScope(entry);
    const held = target.heldContents.get(entry.instanceId);
    if (held && held.storage !== entry.storage) {
      blockers.push(
        `${scope}: Widget ${entry.instanceId} holds ${held.storage} content on the target, the file brings ${entry.storage}.`,
      );
    }
    const value = entry.storage === "asset" && entry.value !== null
      ? assetMap.get(entry.value as number) ?? entry.value
      : unmappable ? entry.value : mapForCompare(entry.value);
    // What would be written: the value, a publication (with publish), or a withdrawal -- which a Draft import
    // marks only where nothing of it is live.
    const same = holdsPhisTransferValue(held, { storage: entry.storage, value })
      && !(options.publish && entry.published && !held!.published)
      && !(entry.withdrawn && !held!.withdrawn && (options.publish || !held!.published));
    contents.push({ instanceId: entry.instanceId, scope, action: decide(held != null, same), published: entry.published });
  }
  contents.sort((left, right) => left.scope.localeCompare(right.scope) || left.instanceId.localeCompare(right.instanceId));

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
    scopes.push({ part: "settings", scope: null, action: same ? "unchanged" : "update" });
  }

  // With publish the file's live Theme becomes the target's, through a publish of that Theme.
  const liveKey = parts.theme?.live ?? null;
  if (options.publish && liveKey != null) {
    const currentLive = target.current.theme?.live ?? null;
    const themeWritten = scopes.some((scope) => scope.scope === `theme:${liveKey}` && scope.action !== "unchanged");
    scopes.push({
      part: "theme",
      scope: null,
      action: currentLive === liveKey && !themeWritten ? "unchanged" : currentLive == null ? "create" : "update",
    });
  }

  // The Working Drafts the written scopes would replace; a live switch publishes its Theme's.
  const written = new Set<string>(scopes.filter((scope) => scope.action !== "unchanged").flatMap((scope) =>
    scope.scope ?? (scope.part === "theme" ? [`theme:${liveKey}`] : [])));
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
      modulePackages: { file: file.modulePackages.fingerprint, target: targetFingerprint, matches },
      missingModules,
      unresolved,
      invalid: [],
      openDrafts,
      scopes,
      contents,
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
