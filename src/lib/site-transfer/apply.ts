import "server-only";

import { SiteCmsDraftConflictError } from "@/db/site-revision-scopes";
import {
  deleteSiteAreaDraftRevision,
  deleteSitePageDraftRevision,
  getSiteCurrentAreaDraft,
  getSiteCurrentAreaModulesDraft,
  getSiteCurrentPageDraft,
  publishSiteAreaModulesRevision,
  publishSiteAreaRevision,
  publishSitePageRevision,
  saveSiteAreaDraftRevision,
  saveSiteAreaModulesDraftRevision,
  saveSitePageDraftRevision,
  SitePageExistsError,
} from "@/db/site-pages";
import {
  deleteSiteNavigationDraftRevision,
  getSiteCurrentNavigationDraft,
  parseSiteNavigationOverlay,
  publishSiteNavigationRevision,
  saveSiteNavigationDraftRevision,
} from "@/db/site-navigation";
import { getSiteThemeScope, publishSiteThemeRevision, saveSiteThemeDraftRevision } from "@/db/site-theme";
import {
  deleteSiteTransferEmptyPageScopeWithDb,
  readSiteTransferKeyedScopesWithDb,
  readSiteTransferPageScopesWithDb,
  readSiteTransferSettingsWithDb,
} from "@/db/site-transfer";
import {
  markSiteWidgetContentsWithdrawn,
  publishSiteWidgetContents,
  readSiteWidgetContentRowsWithDb,
  writeImportedSiteWidgetContents,
} from "@/db/site-widget-content";
import { isPresetWidgetInstance } from "@/db/site-widget-content-sweep.mts";
import { importSiteTranslations } from "@/db/translations";
import { updateSiteTransferSettings } from "@/db/sites";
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
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { applySitePageMetaPatch } from "@/lib/site-cms-write-route";
import {
  buildPhisModulePackages,
  formatPhisSiteTransferContentScope,
  formatPhisSiteTransferPageScope,
  isPhisSiteTransferScopeName,
  type PhisSiteImportApplied,
  type PhisSiteImportAppliedContent,
  type PhisSiteImportPlanReport,
  type PhisSiteImportResult,
  type PhisSiteTransferAreaContent,
  type PhisSiteTransferPageContent,
  type PhisSiteTransferContent,
  type PhisSiteTransferContentValue,
  type PhisSiteTransferFile,
  type PhisSiteTransferPage,
  type PhisSiteTransferPart,
  type PhisSiteTransferScopeName,
} from "@phis/contracts/site-transfer";
import { holdsPhisTransferValue, type PhisSiteImportPlan } from "@/lib/site-transfer/plan";
import {
  collectPhisTreeDraftInstanceIds,
  mintPhisDraftInstanceIds,
  readPhisDraftInstanceRevision,
  readPhisMaxDraftSequence,
  remapPhisTransferReferences,
  replacePhisInstanceIds,
} from "@/lib/site-transfer/references";
import {
  readPhisKeptDraftRevisions,
  readPhisPlacedContent,
  readPhisSiteSnapshot,
  readPhisTreeContentBindings,
} from "@/lib/site-transfer/snapshot";
import type { PhisSiteActor } from "@/lib/site-members";

/**
 * The third step of `phis site import`: writing a plan through the Builder's own functions.
 *
 * Every tree goes through the validation a Builder save runs (`validateCms…WriteInput`, a Navigation's
 * overlay through its parser) twice: once for the plan, before anything is written
 * (`validatePhisSiteImportTrees`, so a dry run names a tree the Builder would refuse), and again by the
 * write itself. Each is stored by the save the Builder's route calls, as a Working Draft. Nothing is
 * written with SQL of its own. What the Server cannot check -- whether a Widget's config is one its Module
 * reads -- is why the plan refuses a different Module package set unless told to ignore it.
 *
 * Draft-origin node ids the target scope does not own get new ids minted under the target's Working
 * Draft (DB.md, CMS node identity), and every reference to them in the tree moves with them. A scope with
 * no Working Draft to mint under gets one first: an empty tree saved through the same function, which the
 * real tree then replaces.
 *
 * In order: settings (one transaction); the Site Pages the file brings and the target lacks, as empty
 * Drafts, so every reference to them has a scope id; the Pages' trees; Themes; Module selections; Area
 * structures; Navigations; the content that hangs on no tree, on the preset nodes' own ids and as drafts
 * (one transaction); translations (one transaction). With `--publish`, only then is anything
 * published -- Themes (the file's live one made the Site's, no other), Module selections, Pages, Areas,
 * Navigations, the content that was live on the source -- so a failure among the Drafts leaves the live
 * Site as it was.
 *
 * A failure stops the import with `PhisSiteImportError`: what was written (`applied`), the scope that
 * failed, and whether it was a conflict with somebody else's write. A placeholder Draft whose real tree
 * was not written is discarded again, and a Page scope the import created with it removed, unless
 * something written meanwhile points at it. A Working Draft that appears on a scope after the plan was
 * made is a conflict unless `--force`. An import never deletes a scope the file does not hold.
 */

/**
 * An import that stopped part way. `applied` is what stayed written, `failedScope` the scope it stopped at
 * (null before the first one, and for what has no name, which the message then says). `conflict` is true where somebody else's write stood in the way -- a Draft
 * that appeared, a Page that was created meanwhile, a Draft state that moved -- and the route answers 409;
 * anything else is a fault and answers 500.
 */
export class PhisSiteImportError extends Error {
  readonly applied: PhisSiteImportApplied[];
  readonly contentsApplied: PhisSiteImportAppliedContent[];
  readonly failedScope: PhisSiteTransferScopeName | null;
  readonly conflict: boolean;

  /** `stoppedAt`: a scope name, or what has none (`settings`, `translations`, `live theme`, `content`). */
  constructor(
    cause: unknown,
    applied: PhisSiteImportApplied[],
    contentsApplied: PhisSiteImportAppliedContent[],
    stoppedAt: string | null,
  ) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(stoppedAt ? `${stoppedAt}: ${message}` : message, { cause });
    this.applied = applied;
    this.contentsApplied = contentsApplied;
    this.failedScope = stoppedAt && isPhisSiteTransferScopeName(stoppedAt) ? stoppedAt : null;
    this.conflict = cause instanceof PhisSiteImportDraftAppearedError
      || cause instanceof SiteCmsDraftConflictError
      || cause instanceof SitePageExistsError;
  }
}

/** A Working Draft on a scope the plan saw without one. */
class PhisSiteImportDraftAppearedError extends Error {}

type Site = { id: number; key: string; sourceLocale: string };

/** The Draft every id is minted under while a tree is only checked: a revision id no revision has. */
const STAND_IN_DRAFT: CmsDraftWriteState = { revisionId: 0xffffffffffff, version: 1, nextNodeSequence: 1 };
/** A Page scope id no scope has, for a Page the import would create, while a tree is only checked. */
const STAND_IN_PAGE_SCOPE_ID = 0x7fffffff;

function describeValidation(validated: { error: string; details?: string[] }) {
  return `${validated.error} ${(validated.details ?? []).join(" ")}`.trim();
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
  return Object.fromEntries(Object.entries(content).map(([instanceId, entry]) => {
    if (entry.storage !== "asset" || entry.value === null) return [idMap.get(instanceId) ?? instanceId, entry];
    const assetId = assetMap.get(entry.value as number);
    if (assetId === undefined) throw new Error(`The content of Widget ${instanceId} shows Asset ${String(entry.value)}, which the plan did not map.`);
    return [idMap.get(instanceId) ?? instanceId, { ...entry, value: assetId }];
  }));
}

/**
 * The tree's content Widgets as a Builder save sends them: each bound Widget's value in its source field,
 * and the content version the target holds for it as the base the write builds on (`versions`). A value the
 * target already shows (`held`, what it exports) is left out, so the save writes nothing for that Widget and
 * an unpublished edit of it stays the current version.
 */
function inlineContent(
  tree: Record<string, unknown>,
  content: PhisSiteTransferContent,
  versions: ReadonlyMap<string, number | null>,
  held: HeldContent = new Map(),
) {
  const byId = new Map(readPhisTreeContentBindings(tree).map((binding) => [binding.instanceId, binding]));
  const widgets = Array.isArray(tree.contentWidgets) ? tree.contentWidgets : [];
  return {
    ...tree,
    contentWidgets: widgets.map((widget) => {
      if (!isPhiRecord(widget) || typeof widget.id !== "string") return widget;
      const binding = byId.get(widget.id);
      if (!binding) return widget;
      const entry = content[widget.id];
      const config = { ...toPhiRecord(widget.config) };
      if (entry) {
        if (holdsPhisTransferValue(held.get(widget.id), entry)) delete config[binding.sourceField];
        else config[binding.sourceField] = entry.value;
      }
      return { ...widget, config, contentVersionId: versions.get(widget.id) ?? null };
    }),
  };
}

/** What the target exports for its Widgets before the import writes anything, by instance id. */
type HeldContent = ReadonlyMap<string, PhisSiteTransferContentValue>;

async function readHeldContent(site: Site, file: PhisSiteTransferFile, wanted: ReadonlySet<PhisSiteTransferPart>): Promise<HeldContent> {
  const parts = (["structure", "pages"] as const).filter((part) => wanted.has(part));
  if (parts.length === 0) return new Map();
  const exported = (await readPhisSiteSnapshot(getPool(), site, parts, buildPhisModulePackages([]))).parts;
  const held = new Map<string, PhisSiteTransferContentValue>([
    ...Object.values(exported.structure?.areas ?? {}),
    ...(exported.pages?.pages ?? []),
  ].flatMap((scope) => Object.entries(scope.content)));
  /*
   * Content without a tree, wherever the target shows it: the file's own entries of that kind, and the preset
   * nodes its trees bind, which the target may hold written with no published tree around them. Preset ids
   * alone: a held value leaves the field out of the save, and a Site's own node that no published tree binds
   * would then be saved as showing no image.
   */
  const standalone = parts.flatMap((part) => file.parts[part]?.contents ?? []).map((entry) => entry.instanceId);
  const trees = [
    ...(wanted.has("structure") ? Object.values(file.parts.structure?.areas ?? {}) : []),
    ...(wanted.has("pages") ? file.parts.pages?.pages ?? [] : []),
  ];
  const preset = trees.flatMap((scope) => Object.keys(scope.content)).filter(isPresetWidgetInstance);
  for (const row of await readPhisPlacedContent(getPool(), site.id, [...standalone, ...preset])) {
    held.set(row.instanceId, row.entry);
  }
  return held;
}

async function readContentVersions(siteId: number, tree: Record<string, unknown>) {
  const ids = readPhisTreeContentBindings(tree).map((binding) => binding.instanceId);
  const rows = await readSiteWidgetContentRowsWithDb(getPool(), siteId, ids);
  return new Map(ids.map((id) => [id, rows.get(id)?.currentVersionId ?? null]));
}

/**
 * The path a Page's write carries: a Site Page's own, or the route path a Module Page's override was
 * saved with, which its tree keeps (`toPortablePageTree`). A Module Page's entry without one is refused.
 */
function readPageWritePath(page: PhisSiteTransferPage, tree: Record<string, unknown>) {
  if (page.path != null) return page.path;
  if (typeof tree.path !== "string") {
    throw new Error(`${formatPhisSiteTransferPageScope(page)} carries no route path in its tree.`);
  }
  return tree.path;
}

function pageAddress(page: PhisSiteTransferPage) {
  return page.ownerModuleId != null && page.presetKey != null
    ? { kind: "preset" as const, ownerModuleId: page.ownerModuleId, presetKey: page.presetKey }
    : { kind: "path" as const, path: page.path! };
}

/** A Page's write as the Builder sends it; `meta` adds the title and description (not to a placeholder). */
function pageWriteBody(page: PhisSiteTransferPage, body: Record<string, unknown>, draft: CmsDraftWriteState | null, meta: boolean) {
  return {
    ...body,
    ...(meta ? { pageMeta: { title: page.meta.title, description: page.meta.description } } : {}),
    area: page.area,
    path: readPageWritePath(page, body),
    sourcePreset: body.sourcePreset ?? null,
    ...(draft ? { draft } : {}),
  };
}

/** The names of the scopes a plan writes; what has no name is asked of the plan by its part. */
function writtenScopeNames(report: PhisSiteImportPlanReport) {
  return new Set<string>(report.scopes.filter((scope) => scope.action !== "unchanged").flatMap((scope) => scope.scope ?? []));
}

/**
 * Every tree the plan would write, checked as the Builder's save checks it, before anything is written:
 * references mapped as the import maps them (a Page the import creates stands in with a scope id no scope
 * has), node ids the target does not own minted under a stand-in Draft, content inlined. What the save
 * refuses lands in the plan's `invalid` and blocks it, so a dry run names it. Runs once every reference
 * resolves; until then the trees cannot be written as they would be, and `unresolved` already blocks.
 */
export function validatePhisSiteImportTrees(file: PhisSiteTransferFile, plan: PhisSiteImportPlan): PhisSiteImportPlan {
  const report = plan.report;
  if (report.unresolved.length > 0) return plan;
  const writes = writtenScopeNames(report);
  const wanted = new Set(report.parts);
  const parts = file.parts;
  const pages = new Map(plan.pageMap);
  for (const sourceId of plan.pagesCreated.keys()) pages.set(sourceId, STAND_IN_PAGE_SCOPE_ID);
  const mapRefs = <T,>(value: T): T => remapPhisTransferReferences(value, { assets: plan.assetMap, pages });
  const mint = (label: string, kind: "area" | "page" | "navigation", tree: Record<string, unknown>) => {
    const owned = new Set(plan.ownedDraftRevisions[label] ?? []);
    const foreign = collectPhisTreeDraftInstanceIds(tree, kind)
      .filter((id) => !owned.has(readPhisDraftInstanceRevision(id) ?? 0));
    return mintPhisDraftInstanceIds(foreign, kind, STAND_IN_DRAFT.revisionId, STAND_IN_DRAFT.nextNodeSequence);
  };
  const invalid: PhisSiteImportPlanReport["invalid"] = [];
  const check = (scope: PhisSiteTransferScopeName, run: () => string | null) => {
    if (!writes.has(scope)) return;
    try {
      const error = run();
      if (error) invalid.push({ scope, error });
    } catch (error) {
      invalid.push({ scope, error: error instanceof Error ? error.message : String(error) });
    }
  };

  if (wanted.has("modules")) {
    for (const [area, entry] of Object.entries(parts.modules?.areas ?? {})) {
      check(`modules:${area}`, () => {
        const validated = validateCmsAreaModulesWriteInput({ area, config: mapRefs(entry.config) });
        return validated.ok ? null : describeValidation(validated);
      });
    }
  }
  if (wanted.has("structure")) {
    for (const [area, entry] of Object.entries(parts.structure?.areas ?? {})) {
      const scope = `structure:${area}` as const;
      check(scope, () => {
        const tree = mapRefs(entry.tree);
        const idMap = mint(scope, "area", tree);
        const body = inlineContent(replacePhisInstanceIds(tree, idMap), mapContent(mapRefs(entry.content), plan.assetMap, idMap), new Map());
        const validated = validateCmsAreaPresetWriteInput({ ...body, area, draft: STAND_IN_DRAFT });
        return validated.ok ? null : describeValidation(validated);
      });
    }
  }
  if (wanted.has("pages")) {
    for (const page of parts.pages?.pages ?? []) {
      const scope = formatPhisSiteTransferPageScope(page);
      check(scope, () => {
        const tree = mapRefs(page.tree);
        const idMap = mint(scope, "page", tree);
        const body = inlineContent(replacePhisInstanceIds(tree, idMap), mapContent(mapRefs(page.content), plan.assetMap, idMap), new Map());
        const validated = validateCmsPageWriteInput(pageWriteBody(page, body, STAND_IN_DRAFT, true));
        return validated.ok ? null : describeValidation(validated);
      });
    }
  }
  if (wanted.has("navigation")) {
    for (const [key, entry] of Object.entries(parts.navigation?.menus ?? {})) {
      const scope = `navigation:${key}` as const;
      check(scope, () => {
        const overlay = mapRefs(entry.overlay);
        parseSiteNavigationOverlay(replacePhisInstanceIds(overlay, mint(scope, "navigation", overlay)), key);
        return null;
      });
    }
  }
  if (invalid.length === 0) return plan;
  invalid.sort((left, right) => left.scope.localeCompare(right.scope));
  const blockers = [
    ...report.blockers,
    `${invalid.length} scope(s) fail the Builder's validation and would not be saved; see invalid.`,
  ];
  return { ...plan, report: { ...report, invalid, blockers, ready: false } };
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

function auditScope(site: Site, actor: PhisSiteActor, part: PhisSiteTransferPart, scope: string | null, meta: Record<string, unknown>) {
  logRuntimeEvent("info", "site.import.scope_written", {
    message: "Site import wrote a scope.",
    siteKey: site.key,
    actorRole: actor.kind,
    ...(actor.kind === "member" ? { userId: actor.userId } : {}),
    targetType: `site-import-${part}`,
    targetId: scope ?? part,
    meta,
  });
}

export async function applyPhisSiteImport(
  site: Site,
  file: PhisSiteTransferFile,
  plan: PhisSiteImportPlan,
  actor: PhisSiteActor,
  /** What follows a publish that the Builder's route does beside it, for a member who imports. */
  hooks: { modulesPublished?: () => Promise<unknown> } = {},
): Promise<PhisSiteImportResult> {
  const report = plan.report;
  if (!report.ready) {
    throw new Error(`The import is refused: ${report.blockers.join(" ")}`);
  }
  if (report.dryRun) {
    throw new Error("A dry run is planned, never applied.");
  }
  const publish = report.publish;
  const force = report.force;
  const writes = writtenScopeNames(report);
  const writesPart = (part: PhisSiteTransferPart) =>
    report.scopes.some((scope) => scope.part === part && scope.scope === null && scope.action !== "unchanged");
  const createdByUserId = actor.kind === "member" ? actor.userId : null;
  const applied: PhisSiteImportApplied[] = [];
  const contentsApplied: PhisSiteImportAppliedContent[] = [];
  const publishedContent: string[] = [];
  /** The target's Widgets whose text the source had withdrawn. */
  const withdrawnContent: string[] = [];
  const collectWithdrawnContent = (tree: Record<string, unknown>, content: PhisSiteTransferContent) => {
    for (const binding of readPhisTreeContentBindings(tree)) {
      if (content[binding.instanceId]?.withdrawn) withdrawnContent.push(binding.instanceId);
    }
  };
  const pool = getPool();
  const message = "Imported with phis site import.";
  const pageMap = new Map(plan.pageMap);
  const mapRefs = <T,>(value: T): T => remapPhisTransferReferences(value, { assets: plan.assetMap, pages: pageMap });
  const parts = file.parts;
  const wanted = new Set(report.parts);
  let current: string | null = null;
  /** Placeholder Drafts this import saved whose real tree is not written yet, with how each goes again. */
  const placeholders = new Map<string, () => Promise<void>>();
  /** Scopes whose open Working Draft is this import's own placeholder. */
  const ownDrafts = new Set<string>();

  const record = (part: PhisSiteTransferPart, scope: PhisSiteTransferScopeName | null, revisionId: number | null) => {
    applied.push({ part, scope, revisionId, published: false });
    auditScope(site, actor, part, scope, { revisionId, published: false });
  };
  const recordPublished = (part: PhisSiteTransferPart, scope: PhisSiteTransferScopeName | null, revisionId: number) => {
    const entry = applied.find((item) => item.part === part && item.scope === scope);
    if (entry) entry.published = true;
    else applied.push({ part, scope, revisionId, published: true });
    auditScope(site, actor, part, scope, { revisionId, published: true });
  };
  let held: HeldContent = new Map();
  /**
   * Whether the file's live value of a Widget is to be published. Not where the target shows it live already:
   * nothing was written for it, and publishing the current version would put an unpublished edit live.
   */
  const publishes = (instanceId: string, entry: PhisSiteTransferContentValue) => {
    const shown = held.get(instanceId);
    return entry.published && !(shown?.published && holdsPhisTransferValue(shown, entry));
  };
  const collectPublishedContent = (tree: Record<string, unknown>, content: PhisSiteTransferContent) => {
    for (const binding of readPhisTreeContentBindings(tree)) {
      const entry = content[binding.instanceId];
      if (entry && publishes(binding.instanceId, entry)) publishedContent.push(binding.instanceId);
    }
  };
  /** Refuses to write over a Working Draft the plan did not see, unless forced (`--force`). */
  const guardDraft = (scope: string, open: boolean) => {
    if (open && !force && !ownDrafts.has(scope)) {
      throw new PhisSiteImportDraftAppearedError(
        "a Working Draft was opened on this scope after the import was planned; plan again, or import with --force.",
      );
    }
  };
  const placeholder = (scope: string, discard: () => Promise<void>) => {
    placeholders.set(scope, discard);
    ownDrafts.add(scope);
  };

  const writtenPages: Array<{ page: PhisSiteTransferPage; scope: PhisSiteTransferScopeName; saved: Awaited<ReturnType<typeof writePage>> }> = [];
  const writtenAreas: Array<{ scope: PhisSiteTransferScopeName; areaMask: number; saved: { revisionId: number; sourcePreset: unknown }; tree: Record<string, unknown>; content: PhisSiteTransferContent }> = [];
  const writtenThemes: Array<{ scope: PhisSiteTransferScopeName; key: string; revisionId: number }> = [];
  const writtenModules: Array<{ scope: PhisSiteTransferScopeName; areaMask: number; revisionId: number }> = [];
  const writtenNavigations: Array<{ scope: PhisSiteTransferScopeName; key: string; revisionId: number }> = [];
  let translationsWritten = 0;

  try {
    held = await readHeldContent(site, file, wanted);

    // Settings: the Site row itself, at once and in one transaction -- a Site has no Draft of its settings.
    if (wanted.has("settings") && parts.settings && writesPart("settings")) {
      current = "settings";
      const incoming = parts.settings;
      const timeZone = normalizePhiTimeZone(incoming.timeZone);
      if (!timeZone) throw new Error(`"${incoming.timeZone}" is not a time zone.`);
      const held = await readSiteTransferSettingsWithDb(pool, site.id);
      if (!held) throw new Error("The target Site no longer exists.");
      await updateSiteTransferSettings({
        siteId: site.id,
        name: incoming.name,
        supportEmail: incoming.supportEmail,
        timeZone,
        defaultLocale: incoming.defaultLocale,
        // Locales are only ever added.
        availableLocales: [...new Set([...held.availableLocales, ...incoming.availableLocales, incoming.defaultLocale])],
      });
      record("settings", null, null);
    }

    // Site Pages the file brings and the target lacks get their scope first, so that every reference to
    // them -- from a Theme, a Module selection, an Area, a Navigation, another Page -- has a scope id.
    const pages = wanted.has("pages") ? parts.pages?.pages ?? [] : [];
    // As planned: a Page made on the target since is a conflict (`createOnly`), not one to write over.
    const creates = new Set(report.scopes.filter((scope) => scope.part === "pages" && scope.action === "create").map((scope) => scope.scope));
    if (plan.pagesCreated.size > 0 || creates.size > 0) {
      for (const page of pages) {
        const scope = formatPhisSiteTransferPageScope(page);
        if (page.path == null || !creates.has(scope)) continue;
        current = scope;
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
        if (!validated.ok) throw new Error(describeValidation(validated));
        const areaMask = resolvePhisCmsAreaMask(page.area);
        const created = await saveSitePageDraftRevision(site.id, validated.value, { createdByUserId, message, createOnly: true });
        const path = page.path;
        placeholder(scope, async () => {
          await deleteSitePageDraftRevision(site.id, { areaMask, address: { kind: "path", path } });
          const scopes = await readSiteTransferPageScopesWithDb(pool, site.id);
          const made = scopes.find((candidate) => resolvePhisCmsAreaKey(candidate.areaId) === page.area && candidate.path === created.path);
          if (made) await deleteSiteTransferEmptyPageScopeWithDb(pool, site.id, made.scopeId);
        });
      }
      current = null;
      const scopes = await readSiteTransferPageScopesWithDb(pool, site.id);
      for (const [sourceId, identity] of plan.pagesCreated) {
        const scope = scopes.find((candidate) =>
          resolvePhisCmsAreaKey(candidate.areaId) === identity.area && candidate.path === identity.path);
        if (!scope) throw new Error(`pages:${identity.area}${identity.path} was not created.`);
        pageMap.set(sourceId, scope.scopeId);
      }
    }

    // Pages' trees.
    for (const page of pages) {
      const scope = formatPhisSiteTransferPageScope(page);
      if (!writes.has(scope)) continue;
      current = scope;
      const saved = await writePage(site, createdByUserId, plan.sameOrigin, page, mapRefs(page.tree), mapRefs(page.content), plan.assetMap, held, message, {
        guard: (open) => guardDraft(scope, open),
        placeholder: (discard) => placeholder(scope, discard),
      });
      placeholders.delete(scope);
      writtenPages.push({ page, scope, saved });
      collectWithdrawnContent(saved.tree, saved.content);
      record("pages", scope, saved.revisionId);
    }

    // Themes: no node ids, a keyed Draft each.
    for (const [key, entry] of Object.entries(wanted.has("theme") ? parts.theme?.themes ?? {} : {})) {
      const scope = `theme:${key}` as const;
      if (!writes.has(scope)) continue;
      current = scope;
      guardDraft(scope, (await getSiteThemeScope(site.id, { key }))?.workingDraftRevisionId != null);
      const saved = await saveSiteThemeDraftRevision(site.id, { key, label: entry.label, theme: mapRefs(entry.theme), message }, { createdByUserId });
      writtenThemes.push({ scope, key, revisionId: saved.revisionId });
      record("theme", scope, saved.revisionId);
    }

    // Module selections, before the structures that may depend on them.
    for (const [area, entry] of Object.entries(wanted.has("modules") ? parts.modules?.areas ?? {} : {})) {
      const scope = `modules:${area}` as const;
      if (!writes.has(scope)) continue;
      current = scope;
      const areaMask = resolvePhisCmsAreaMask(area);
      const open = await getSiteCurrentAreaModulesDraft(site.id, { areaMask });
      guardDraft(scope, open != null);
      const validated = validateCmsAreaModulesWriteInput({
        area,
        config: mapRefs(entry.config),
        ...(open ? { draft: open.draft } : {}),
      });
      if (!validated.ok) throw new Error(describeValidation(validated));
      const saved = await saveSiteAreaModulesDraftRevision(site.id, validated.value, { createdByUserId, message });
      writtenModules.push({ scope, areaMask, revisionId: saved.revisionId });
      record("modules", scope, saved.revisionId);
    }

    // Area structures.
    for (const [area, entry] of Object.entries(wanted.has("structure") ? parts.structure?.areas ?? {} : {})) {
      const scope = `structure:${area}` as const;
      if (!writes.has(scope)) continue;
      current = scope;
      const areaMask = resolvePhisCmsAreaMask(area);
      const tree = mapRefs(entry.tree);
      const content = mapRefs(entry.content);
      const save = async (body: Record<string, unknown>, draft: CmsDraftWriteState | null) => {
        const validated = validateCmsAreaPresetWriteInput({ ...body, area, ...(draft ? { draft } : {}) });
        if (!validated.ok) throw new Error(describeValidation(validated));
        return saveSiteAreaDraftRevision(site.id, validated.value, { createdByUserId, message });
      };
      const readDraft = async () => (await getSiteCurrentAreaDraft(site.id, { areaMask }))?.draft ?? null;
      let draft = await readDraft();
      guardDraft(scope, draft != null);
      let ids = await planInstanceIds(site, plan.sameOrigin, "area", tree, draft);
      if (ids.foreign.length > 0 && !draft) {
        const made = await save({
          sourcePreset: tree.sourcePreset,
          ...(tree.preset !== undefined ? { preset: tree.preset } : {}),
          regions: [],
          overlays: [],
          layoutNodes: [],
          contentWidgets: [],
          controllerSettings: [],
        }, null);
        placeholder(scope, async () => {
          await deleteSiteAreaDraftRevision(site.id, { areaMask, sourcePreset: made.sourcePreset as Parameters<typeof deleteSiteAreaDraftRevision>[1]["sourcePreset"] });
        });
        draft = await readDraft();
        ids = await planInstanceIds(site, plan.sameOrigin, "area", tree, draft);
      }
      const finalTree = replacePhisInstanceIds(tree, ids.idMap);
      const finalContent = mapContent(content, plan.assetMap, ids.idMap);
      const body = inlineContent(finalTree, finalContent, await readContentVersions(site.id, finalTree), held);
      const saved = await save(body, draft ? { ...draft, nextNodeSequence: ids.nextNodeSequence ?? draft.nextNodeSequence } : null);
      placeholders.delete(scope);
      writtenAreas.push({ scope, areaMask, saved, tree: finalTree, content: finalContent });
      collectWithdrawnContent(finalTree, finalContent);
      record("structure", scope, saved.revisionId);
    }

    // Navigations, last of the trees: their items point at Pages.
    if (wanted.has("navigation")) {
      const navScopes = await readSiteTransferKeyedScopesWithDb(pool, site.id, "navigation");
      for (const [key, entry] of Object.entries(parts.navigation?.menus ?? {})) {
        const scope = `navigation:${key}` as const;
        if (!writes.has(scope)) continue;
        current = scope;
        const overlay = mapRefs(entry.overlay);
        const readDraft = async () => {
          const open = await getSiteCurrentNavigationDraft(site.id, { key });
          return open ? { revisionId: open.revisionId, nextNodeSequence: open.nextNodeSequence } : null;
        };
        let draft = await readDraft();
        guardDraft(scope, draft != null);
        let ids = await planInstanceIds(site, plan.sameOrigin, "navigation", overlay, draft);
        if (ids.foreign.length > 0 && !draft) {
          const published = navScopes.find((candidate) => candidate.key === key)?.publishedNextNodeSequence ?? 1;
          await saveSiteNavigationDraftRevision(site.id, {
            key,
            overlay: { navKey: key, itemOverrides: [], customItems: [], tombstones: [] },
            nextNodeSequence: published,
          }, { createdByUserId });
          placeholder(scope, async () => {
            await deleteSiteNavigationDraftRevision(site.id, { key });
          });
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
        }, { createdByUserId });
        placeholders.delete(scope);
        writtenNavigations.push({ scope, key, revisionId: saved.revisionId });
        record("navigation", scope, saved.revisionId);
      }
    }

    // Content on preset nodes no tree of the file binds: their ids are the same here.
    const writtenContents = new Set(report.contents.filter((entry) => entry.action !== "unchanged").map((entry) => entry.instanceId));
    const standalone: Array<PhisSiteTransferAreaContent | PhisSiteTransferPageContent> = [
      ...(wanted.has("structure") ? parts.structure?.contents ?? [] : []),
      ...(wanted.has("pages") ? parts.pages?.contents ?? [] : []),
    ].filter((entry) => writtenContents.has(entry.instanceId));
    if (standalone.length > 0) {
      current = "content";
      await writeImportedSiteWidgetContents({
        siteId: site.id,
        createdByUserId,
        items: standalone.flatMap((entry) => {
          const assetId = entry.storage === "asset" && entry.value !== null ? plan.assetMap.get(entry.value as number) : null;
          if (assetId === undefined) {
            throw new Error(`The content of Widget ${entry.instanceId} shows Asset ${String(entry.value)}, which the plan did not map.`);
          }
          const value = entry.storage === "asset" ? assetId : mapRefs(entry.value);
          if (holdsPhisTransferValue(held.get(entry.instanceId), { storage: entry.storage, value })) return [];
          return [{
            instanceId: entry.instanceId,
            storage: entry.storage,
            value,
            referenceAreaId: resolvePhisCmsAreaMask(entry.area),
            place: "presetKey" in entry
              ? {
                  scope: "page" as const,
                  area: entry.area,
                  pageScopeId: null,
                  ownerModuleId: entry.ownerModuleId,
                  presetKey: entry.presetKey,
                }
              : { scope: "area" as const, area: entry.area },
          }];
        }),
      });
      for (const entry of standalone) {
        contentsApplied.push({ instanceId: entry.instanceId, scope: formatPhisSiteTransferContentScope(entry), published: false });
        const value = entry.storage === "asset" && entry.value !== null
          ? plan.assetMap.get(entry.value as number)!
          : entry.storage === "asset" ? null : mapRefs(entry.value);
        if (publishes(entry.instanceId, { ...entry, value })) publishedContent.push(entry.instanceId);
        if (entry.withdrawn) withdrawnContent.push(entry.instanceId);
      }
      logRuntimeEvent("info", "site.import.contents_written", {
        message: "Site import wrote content without a tree.",
        siteKey: site.key,
        actorRole: actor.kind,
        ...(actor.kind === "member" ? { userId: actor.userId } : {}),
        targetType: "site-import-content",
        meta: { contents: standalone.length },
      });
    }

    // Marked while everything is still a Draft, so no publish from here on takes such a text for a new one.
    await markSiteWidgetContentsWithdrawn({ siteId: site.id, instanceIds: withdrawnContent, takeOffLive: false });

    // Translations: added and updated, never deleted, in one transaction.
    if (wanted.has("translations") && parts.translations) {
      current = "translations";
      translationsWritten = await importSiteTranslations(site.id, parts.translations.entries);
      record("translations", null, null);
    }

    // Only now is anything published: a failure above left the live Site as it was.
    if (publish) {
      const live = wanted.has("theme") ? parts.theme?.live ?? null : null;
      for (const theme of writtenThemes) {
        current = theme.scope;
        await publishSiteThemeRevision(site.id, { key: theme.key, revisionId: theme.revisionId, makeLive: theme.key === live });
        recordPublished("theme", theme.scope, theme.revisionId);
      }
      if (live != null && writesPart("theme") && !writtenThemes.some((theme) => theme.key === live)) {
        // The live Theme is the target's already, as stored: its published revision is published again.
        current = "live theme";
        const scope = await getSiteThemeScope(site.id, { key: live });
        if (!scope || scope.publishedRevisionId == null) throw new Error(`The target has no published Theme "${live}".`);
        guardDraft(`theme:${live}`, scope.workingDraftRevisionId != null);
        const result = await publishSiteThemeRevision(site.id, { key: live, revisionId: scope.publishedRevisionId });
        recordPublished("theme", null, result.revisionId);
      }
      for (const modules of writtenModules) {
        current = modules.scope;
        await publishSiteAreaModulesRevision(site.id, { areaMask: modules.areaMask, revisionId: modules.revisionId });
        recordPublished("modules", modules.scope, modules.revisionId);
      }
      // As a Builder publish does: activating a package's Module takes the products it proposes, as who activated it.
      if (writtenModules.length > 0 && hooks.modulesPublished) {
        try {
          await hooks.modulesPublished();
        } catch (hookError) {
          logRuntimeEvent("error", "site.import.products_failed", {
            message: "Taking the proposed products after an import published a Module selection failed.",
            siteKey: site.key,
            error: normalizeLogThrowable(hookError),
          });
        }
      }
      for (const { page, scope, saved } of writtenPages) {
        current = scope;
        await publishSitePageRevision(site.id, {
          areaMask: resolvePhisCmsAreaMask(page.area),
          address: saved.address,
          revisionId: saved.revisionId,
          texts: { mode: "none" },
        });
        collectPublishedContent(saved.tree, saved.content);
        recordPublished("pages", scope, saved.revisionId);
      }
      for (const area of writtenAreas) {
        current = area.scope;
        await publishSiteAreaRevision(site.id, {
          areaMask: area.areaMask,
          sourcePreset: area.saved.sourcePreset as Parameters<typeof publishSiteAreaRevision>[1]["sourcePreset"],
          revisionId: area.saved.revisionId,
          texts: { mode: "none" },
        });
        collectPublishedContent(area.tree, area.content);
        recordPublished("structure", area.scope, area.saved.revisionId);
      }
      for (const navigation of writtenNavigations) {
        current = navigation.scope;
        await publishSiteNavigationRevision(site.id, { key: navigation.key, revisionId: navigation.revisionId });
        recordPublished("navigation", navigation.scope, navigation.revisionId);
      }

      // What the source had withdrawn leaves the target's live Site with the same publish.
      current = "content";
      await markSiteWidgetContentsWithdrawn({ siteId: site.id, instanceIds: withdrawnContent, takeOffLive: true });

      // The content of what was published goes live with it, where it was live on the source.
      if (publishedContent.length > 0) {
        current = "content";
        const rows = [...(await readSiteWidgetContentRowsWithDb(pool, site.id, publishedContent)).values()];
        // All of it in one transaction: it goes live together or not at all.
        const items = rows.flatMap((row) => row.currentVersionId != null && row.currentVersionId !== row.publishedVersionId
          ? [{ contentId: row.id, versionId: row.currentVersionId }]
          : []);
        if (items.length > 0) {
          const outcome = await publishSiteWidgetContents({ siteId: site.id, items });
          if (!outcome.ok) {
            const refused = rows.find((row) => row.id === outcome.contentId);
            throw new Error(`Content of Widget ${refused?.instanceId ?? outcome.contentId} could not be published (${outcome.reason}).`);
          }
        }
        const live = new Set(publishedContent);
        for (const entry of contentsApplied) entry.published = live.has(entry.instanceId);
      }
    }
  } catch (error) {
    await discardPlaceholders(site, placeholders);
    throw new PhisSiteImportError(error, applied, contentsApplied, current);
  }

  return { ...report, applied, contentsApplied, translationsWritten };
}

/**
 * Takes back the placeholder Drafts whose real tree was not written. One that cannot go is logged and
 * left: the import's own error is the one the caller needs, and this one names the scope to look at.
 */
async function discardPlaceholders(site: Site, placeholders: ReadonlyMap<string, () => Promise<void>>) {
  for (const [scope, discard] of placeholders) {
    try {
      await discard();
    } catch (error) {
      logRuntimeEvent("error", "site.import.placeholder_left", {
        message: "A placeholder Draft of a failed site import could not be discarded.",
        siteKey: site.key,
        targetId: scope,
        error: normalizeLogThrowable(error),
      });
    }
  }
}

/** One Page: its Working Draft (made first where ids need minting), its tree, its title and description. */
async function writePage(
  site: Site,
  createdByUserId: number | null,
  sameOrigin: boolean,
  page: PhisSiteTransferPage,
  tree: Record<string, unknown>,
  content: PhisSiteTransferContent,
  assetMap: ReadonlyMap<number, number>,
  held: HeldContent,
  message: string,
  hooks: { guard: (open: boolean) => void; placeholder: (discard: () => Promise<void>) => void },
) {
  const areaMask = resolvePhisCmsAreaMask(page.area);
  const address = pageAddress(page);
  const readDraft = async () => (await getSiteCurrentPageDraft(site.id, { areaMask, address }))?.draft ?? null;
  const save = async (body: Record<string, unknown>, draft: CmsDraftWriteState | null, meta: boolean) => {
    const validated = validateCmsPageWriteInput(pageWriteBody(page, body, draft, meta));
    if (!validated.ok) throw new Error(describeValidation(validated));
    const withMeta = await applySitePageMetaPatch({
      siteId: site.id,
      sourceLocale: site.sourceLocale,
      pageInput: validated.value,
    });
    return saveSitePageDraftRevision(site.id, withMeta.value, { createdByUserId, message });
  };

  let draft = await readDraft();
  hooks.guard(draft != null);
  let ids = await planInstanceIds(site, sameOrigin, "page", tree, draft);
  if (ids.foreign.length > 0 && !draft) {
    await save({
      sourcePreset: tree.sourcePreset ?? null,
      ...(page.path == null ? { path: readPageWritePath(page, tree) } : {}),
      page: {},
      overlays: [],
      layoutNodes: [],
      contentWidgets: [],
      controllerSettings: [],
    }, null, false);
    hooks.placeholder(async () => {
      await deleteSitePageDraftRevision(site.id, { areaMask, address });
    });
    draft = await readDraft();
    ids = await planInstanceIds(site, sameOrigin, "page", tree, draft);
  }
  const finalTree = replacePhisInstanceIds(tree, ids.idMap);
  const finalContent = mapContent(content, assetMap, ids.idMap);
  const body = inlineContent(finalTree, finalContent, await readContentVersions(site.id, finalTree), held);
  const saved = await save(body, draft ? { ...draft, nextNodeSequence: ids.nextNodeSequence ?? draft.nextNodeSequence } : null, true);
  return { revisionId: saved.revisionId, address, tree: finalTree, content: finalContent };
}
