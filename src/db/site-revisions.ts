import "server-only";

import type { PoolClient } from "pg";

import {
  collectRevisionWidgetInstanceIds,
  deleteOrphanedSiteWidgetContentWithDb,
} from "@/db/site-widget-content";
import { userDisplayNameSql } from "@/db/user-profiles";
import { getPool, withTransaction } from "@/lib/db";
import { hasPhiFlag } from "@/lib/helpers/flags";
import { resolvePhisCmsAreaKey, resolvePhisCmsAreaMask } from "@/lib/constants/cms-areas";
import { PhiCmsAreaRevisionFlags, PhiCmsRevisionFlags } from "@phis/contracts/cms";
import { normalizeSiteCmsPath } from "@/lib/helpers/cms-path";
import { requireSiteNavigationScopeKey } from "@/db/site-navigation";
import { normalizeSiteThemeScopeKey } from "@/db/site-theme";
import {
  collectSiteCmsReferences,
  keepExistingSiteCmsReferenceTargetsWithDb,
} from "@/db/site-cms-references";
import {
  deleteSiteRevisionsWithDb,
  getSiteKeyedScopeWithDb,
  getSiteRevisionByIdWithDb,
  insertSiteRevisionWithDb,
  pruneSiteRevisionScopeReferencesWithDb,
  replaceSiteRevisionReferencesWithDb,
  setSiteRevisionScopePointersWithDb,
  SITE_REVISION_TABLES,
  type SiteRevisionKind,
  type SiteRevisionTable,
} from "@/db/site-revision-scopes";
import { phiPrepared } from "@/lib/db-prepared";
import { validateCmsAreaModulesRevisionTree } from "@/lib/cms/write-validation";

type DbQueryable = Pick<PoolClient, "query">;

export type SiteRevisionPresetIdentity = {
  ownerModuleId: string;
  presetKey: string;
};

export type SiteRevisionPageAddress =
  | { kind: "path"; path: string }
  | ({ kind: "preset" } & SiteRevisionPresetIdentity);

export type SiteRevisionScopeInput =
  | {
      kind: "area";
      areaMask: number;
      sourcePreset: SiteRevisionPresetIdentity;
    }
  | {
      /** An Area's Module selection: the Modules half of the Area's history, kept apart from its structure. */
      kind: "modules";
      areaMask: number;
    }
  | {
      kind: "page";
      areaMask: number;
      address: SiteRevisionPageAddress;
    }
  | {
      kind: "navigation";
      key: string;
    }
  | {
      kind: "theme";
      key?: string | null;
    };

/**
 * What a history row or scope is of. `modules` is the Module-selection half of an Area, stored beside the
 * Area's structure revisions in the same table and told apart by a flag; every other kind is its own table.
 */
export type SiteRevisionListKind = SiteRevisionKind | "modules";

export type SiteRevisionScopeSummary = {
  kind: SiteRevisionListKind;
  area: string;
  path: string | null;
  navKey: string | null;
  themeKey: string | null;
  publishedRevisionId: number | null;
  workingDraftRevisionId: number | null;
};

export type SiteRevisionHistoryRow = {
  /** `modules` for an Area's Module-selection revision, `area` for its structure, else the scope kind. */
  kind: SiteRevisionListKind;
  revisionId: number;
  createdAt: string;
  createdByUserId: number | null;
  createdByLabel: string | null;
  /**
   * When and by whom a Working Draft was last rewritten in place (`meta_json.saved`); null for a row
   * that was never saved again after it was created, whose `createdAt` says the same.
   */
  savedAt: string | null;
  savedByLabel: string | null;
  message: string | null;
  meta: Record<string, unknown>;
  sourceRevisionId: number | null;
  isPublished: boolean;
  isWorkingDraft: boolean;
  isDeleted: boolean;
  sourcePreset: (SiteRevisionPresetIdentity & { sourcePresetVersion: number }) | null;
};

export type SiteRevisionHistoryResult = {
  scope: SiteRevisionScopeSummary;
  rows: SiteRevisionHistoryRow[];
};

export type RestoreSiteRevisionResult = {
  scope: SiteRevisionScopeSummary;
  restoredFromRevisionId: number;
  revisionId: number;
};

function normalizeNavigationKeyPart(input: string) {
  const normalized = input.trim().toLowerCase();
  if (!normalized || normalized.includes(":")) {
    throw new Error("navKey must be provided without area prefix.");
  }

  return normalized;
}

function buildScopeSummary(
  input: SiteRevisionScopeInput,
  pointers: {
    publishedRevisionId: number | null;
    workingDraftRevisionId: number | null;
  },
): SiteRevisionScopeSummary {
  if (input.kind === "navigation") {
    const [area, navKey] = requireSiteNavigationScopeKey(input.key).split(":");
    return {
      kind: "navigation",
      area,
      path: null,
      navKey,
      themeKey: null,
      publishedRevisionId: pointers.publishedRevisionId,
      workingDraftRevisionId: pointers.workingDraftRevisionId,
    };
  }

  if (input.kind === "theme") {
    return {
      kind: "theme",
      area: "site",
      path: null,
      navKey: null,
      themeKey: normalizeSiteThemeScopeKey(input.key),
      publishedRevisionId: pointers.publishedRevisionId,
      workingDraftRevisionId: pointers.workingDraftRevisionId,
    };
  }

  const area = resolvePhisCmsAreaKey(input.areaMask);
  return {
    kind: input.kind,
    area,
    path: input.kind === "page" && input.address.kind === "path"
      ? normalizeSiteCmsPath(input.address.path)
      : null,
    navKey: null,
    themeKey: null,
    publishedRevisionId: pointers.publishedRevisionId,
    workingDraftRevisionId: pointers.workingDraftRevisionId,
  };
}

function mapRevisionRows(
  rows: Array<{
    id: number;
    flags: number;
    message: string | null;
    meta_json: Record<string, unknown> | null;
    source_revision_id: number | null;
    created_by_user_id: number | null;
    created_by_label: string | null;
    created_at: string;
    saved_at: string | null;
    saved_by_label: string | null;
    source_preset: unknown;
  }>,
  kind: SiteRevisionListKind,
  scope: {
    publishedRevisionId: number | null;
    workingDraftRevisionId: number | null;
  },
): SiteRevisionHistoryRow[] {
  return rows.map((row) => {
    const source = row.source_preset;
    const sourceRecord = source && typeof source === "object" && !Array.isArray(source)
      ? source as Record<string, unknown>
      : null;
    const sourcePreset = sourceRecord &&
      typeof sourceRecord.ownerModuleId === "string" && typeof sourceRecord.presetKey === "string" &&
      Number.isInteger(sourceRecord.sourcePresetVersion) && (sourceRecord.sourcePresetVersion as number) > 0
      ? {
          ownerModuleId: sourceRecord.ownerModuleId,
          presetKey: sourceRecord.presetKey,
          sourcePresetVersion: sourceRecord.sourcePresetVersion as number,
        }
      : null;
    return {
      kind,
      revisionId: row.id,
      createdAt: row.created_at,
      createdByUserId: row.created_by_user_id,
      createdByLabel: row.created_by_label,
      savedAt: row.saved_at,
      savedByLabel: row.saved_by_label,
      message: row.message,
      meta: row.meta_json && typeof row.meta_json === "object" && !Array.isArray(row.meta_json)
        ? row.meta_json
        : {},
      sourceRevisionId: row.source_revision_id,
      // An Area publishes its structure and its Module selection apart, so each kind reads only its own
      // pointer pair. A Modules revision carries no `sourcePreset`, so it reads null.
      isPublished: scope.publishedRevisionId === row.id,
      isWorkingDraft: scope.workingDraftRevisionId === row.id,
      isDeleted: hasPhiFlag(row.flags, PhiCmsRevisionFlags.Deleted),
      sourcePreset,
    };
  });
}

/** Which half of an Area's history a scope reads: its structure revisions or its Module selections. */
type AreaRevisionPart = "structure" | "modules";

/** The condition that keeps one half of an Area's revision rows; the half is the Modules flag. */
function areaPartSql(alias: string, part: AreaRevisionPart) {
  return `(${alias}.flags & ${PhiCmsAreaRevisionFlags.Modules}) ${part === "modules" ? "<>" : "="} 0`;
}

async function listRevisionRowsWithDb(
  db: DbQueryable,
  table: SiteRevisionTable,
  scopeId: number,
  part: AreaRevisionPart | null,
) {
  const { rows } = await db.query<{
    id: number;
    flags: number;
    message: string | null;
    meta_json: Record<string, unknown> | null;
    source_revision_id: number | null;
    created_by_user_id: number | null;
    created_by_label: string | null;
    created_at: string;
    saved_at: string | null;
    saved_by_label: string | null;
    source_preset: unknown;
  }>(
    `SELECT revision.id,
            revision.flags,
            revision.message,
            revision.meta_json,
            revision.source_revision_id,
            revision.created_by_user_id,
            COALESCE(
              ${userDisplayNameSql("profile")},
              account.email_normalized,
              CASE
                WHEN revision.created_by_user_id IS NOT NULL
                  THEN 'User #' || revision.created_by_user_id::text
                ELSE NULL
              END
            ) AS created_by_label,
            revision.created_at,
            revision.meta_json #>> '{saved,at}' AS saved_at,
            CASE
              WHEN revision.meta_json ? 'saved' THEN COALESCE(
                ${userDisplayNameSql("saved_profile")},
                saved_account.email_normalized,
                CASE
                  WHEN saved.user_id IS NOT NULL
                    THEN 'User #' || saved.user_id::text
                  ELSE NULL
                END
              )
              ELSE NULL
            END AS saved_by_label,
            -- The whole tree is not needed for the list, and history grows with every publish.
            revision.tree_json->'sourcePreset' AS source_preset
     FROM phis.${table.revisionTable} revision
     LEFT JOIN phis.user_account_directory account
       ON account.id = revision.created_by_user_id
     LEFT JOIN phis.user_profiles profile
       ON profile.user_id = revision.created_by_user_id
     CROSS JOIN LATERAL (
       SELECT (revision.meta_json #>> '{saved,byUserId}')::int AS user_id
     ) saved
     LEFT JOIN phis.user_account_directory saved_account
       ON saved_account.id = saved.user_id
     LEFT JOIN phis.user_profiles saved_profile
       ON saved_profile.user_id = saved.user_id
     WHERE revision.${table.scopeColumn} = $1${part ? ` AND ${areaPartSql("revision", part)}` : ""}
     ORDER BY revision.created_at DESC, revision.id DESC`,
    [scopeId],
  );

  return rows;
}

async function getAreaScopeWithDb(
  db: DbQueryable,
  siteId: number,
  areaMask: number,
  forUpdate = false,
): Promise<{
  id: number;
  publishedRevisionId: number | null;
  workingDraftRevisionId: number | null;
  workingModuleDraftRevisionId: number | null;
  publishedModulesRevisionId: number | null;
} | null> {
  const { rows } = await db.query<{
    id: number;
    published_revision_id: number | null;
    working_draft_revision_id: number | null;
    working_module_draft_revision_id: number | null;
    published_modules_revision_id: number | null;
  }>(phiPrepared(
    `SELECT id, published_revision_id, working_draft_revision_id, working_module_draft_revision_id,
            published_modules_revision_id
     FROM phis.site_area_scopes
     WHERE site_id = $1
       AND area_id = $2
     LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
    [siteId, areaMask],
  ));

  const row = rows[0];
  return row
    ? {
        id: row.id,
        publishedRevisionId: row.published_revision_id,
        workingDraftRevisionId: row.working_draft_revision_id,
        workingModuleDraftRevisionId: row.working_module_draft_revision_id,
        publishedModulesRevisionId: row.published_modules_revision_id,
      }
    : null;
}

async function getPageScopeWithDb(
  db: DbQueryable,
  siteId: number,
  areaMask: number,
  address: SiteRevisionPageAddress,
  forUpdate = false,
): Promise<{
  id: number;
  publishedRevisionId: number | null;
  workingDraftRevisionId: number | null;
} | null> {
  const normalizedPath = address.kind === "path" ? normalizeSiteCmsPath(address.path) : null;
  const { rows } = await db.query<{
    id: number;
    published_revision_id: number | null;
    working_draft_revision_id: number | null;
  }>(phiPrepared(
    `SELECT id, published_revision_id, working_draft_revision_id
     FROM phis.site_page_scopes
     WHERE site_id = $1
       AND area_id = $2
       AND ${address.kind === "path"
         ? "path = $3 AND owner_module_id IS NULL AND preset_key IS NULL"
         : "path IS NULL AND owner_module_id = $3 AND preset_key = $4"}
     LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
    address.kind === "path"
      ? [siteId, areaMask, normalizedPath]
      : [siteId, areaMask, address.ownerModuleId, address.presetKey],
  ));

  const row = rows[0];
  return row
    ? {
        id: row.id,
        publishedRevisionId: row.published_revision_id,
        workingDraftRevisionId: row.working_draft_revision_id,
      }
    : null;
}

export type ResolvedRevisionScope =
  | {
      kind: "area";
      /** The half of the Area the request is about; the two pointers below are that half's own. */
      part: AreaRevisionPart;
      areaMask: number;
      sourcePreset: SiteRevisionPresetIdentity | null;
      scopeId: number | null;
      publishedRevisionId: number | null;
      workingDraftRevisionId: number | null;
      /** The other half's pointers: they stay live whichever half a delete is about. */
      otherPartRevisionIds: readonly (number | null)[];
    }
  | {
      kind: "page";
      areaMask: number;
      address: SiteRevisionPageAddress;
      scopeId: number | null;
      publishedRevisionId: number | null;
      workingDraftRevisionId: number | null;
    }
  | {
      kind: "navigation";
      key: string;
      scopeId: number | null;
      publishedRevisionId: number | null;
      workingDraftRevisionId: number | null;
    }
  | {
      kind: "theme";
      key: string;
      scopeId: number | null;
      publishedRevisionId: number | null;
      workingDraftRevisionId: number | null;
    };

/**
 * `forUpdate` holds the scope row for the rest of the transaction. Restore and history delete decide on
 * its pointers -- which revisions are live, which one the new Draft replaces -- and a publish or save
 * moving them in between would leave a pointer on a revision this transaction deletes.
 */
async function resolveRevisionScopeWithDb(
  db: DbQueryable,
  siteId: number,
  input: SiteRevisionScopeInput,
  options?: { forUpdate?: boolean },
): Promise<ResolvedRevisionScope> {
  const forUpdate = options?.forUpdate ?? false;
  if (input.kind === "area" || input.kind === "modules") {
    const scope = await getAreaScopeWithDb(db, siteId, input.areaMask, forUpdate);
    const structure = [scope?.publishedRevisionId ?? null, scope?.workingDraftRevisionId ?? null] as const;
    const modules = [scope?.publishedModulesRevisionId ?? null, scope?.workingModuleDraftRevisionId ?? null] as const;
    const own = input.kind === "modules" ? modules : structure;
    return {
      kind: "area",
      part: input.kind === "modules" ? "modules" : "structure",
      areaMask: input.areaMask,
      sourcePreset: input.kind === "area" ? input.sourcePreset : null,
      scopeId: scope?.id ?? null,
      publishedRevisionId: own[0],
      workingDraftRevisionId: own[1],
      otherPartRevisionIds: input.kind === "modules" ? structure : modules,
    };
  }

  if (input.kind === "page") {
    const address = input.address.kind === "path"
      ? { kind: "path" as const, path: normalizeSiteCmsPath(input.address.path) }
      : input.address;
    const scope = await getPageScopeWithDb(db, siteId, input.areaMask, address, forUpdate);
    return {
      kind: "page",
      areaMask: input.areaMask,
      address,
      scopeId: scope?.id ?? null,
      publishedRevisionId: scope?.publishedRevisionId ?? null,
      workingDraftRevisionId: scope?.workingDraftRevisionId ?? null,
    };
  }

  if (input.kind === "theme") {
    const normalizedKey = normalizeSiteThemeScopeKey(input.key);
    const scope = await getSiteKeyedScopeWithDb(db, SITE_REVISION_TABLES.theme, siteId, normalizedKey, {
      forUpdate,
    });
    return {
      kind: "theme",
      key: normalizedKey,
      scopeId: scope?.id ?? null,
      publishedRevisionId: scope?.publishedRevisionId ?? null,
      workingDraftRevisionId: scope?.workingDraftRevisionId ?? null,
    };
  }

  const normalizedKey = requireSiteNavigationScopeKey(input.key);
  const scope = await getSiteKeyedScopeWithDb(
    db,
    SITE_REVISION_TABLES.navigation,
    siteId,
    normalizedKey,
    { forUpdate },
  );
  return {
    kind: "navigation",
    key: normalizedKey,
    scopeId: scope?.id ?? null,
    publishedRevisionId: scope?.publishedRevisionId ?? null,
    workingDraftRevisionId: scope?.workingDraftRevisionId ?? null,
  };
}

/**
 * The Draft metadata a restored revision starts with.
 *
 * Without it the new Working Draft carried `meta_json = '{}'`, and the next save refused it for lacking
 * canonical Draft metadata -- a restore that left the Draft unusable. The version and the node sequence
 * are taken above everything the scope has used: the version so an editor still holding the old Draft
 * is told it changed, the sequence so a node created now cannot take an instance id one of the scope's
 * revisions already carries.
 */
async function readRestoredDraftMetaWithDb(
  db: DbQueryable,
  table: SiteRevisionTable,
  scopeId: number,
) {
  const { rows } = await db.query<{ version: string | null; next_node_sequence: string | null }>(
    `SELECT MAX(CASE WHEN jsonb_typeof(meta_json->'draft'->'version') = 'number'
                     THEN (meta_json->'draft'->>'version')::bigint END)::text AS version,
            MAX(CASE WHEN jsonb_typeof(meta_json->'draft'->'nextNodeSequence') = 'number'
                     THEN (meta_json->'draft'->>'nextNodeSequence')::bigint END)::text
              AS next_node_sequence
     FROM phis.${table.revisionTable}
     WHERE ${table.scopeColumn} = $1`,
    [scopeId],
  );
  return {
    version: Number(rows[0]?.version ?? 0) + 1,
    nextNodeSequence: Math.max(1, Number(rows[0]?.next_node_sequence ?? 1)),
  };
}

async function cleanupEmptyPageScopeWithDb(db: DbQueryable, scopeId: number) {
  const { rows } = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM phis.site_page_revisions
     WHERE page_scope_id = $1`,
    [scopeId],
  );
  const revisionCount = Number.parseInt(rows[0]?.count ?? "0", 10);
  if (revisionCount > 0) {
    return;
  }

  await db.query(
    `DELETE FROM phis.site_page_scopes
     WHERE id = $1
       AND published_revision_id IS NULL
       AND working_draft_revision_id IS NULL`,
    [scopeId],
  );
}

class SiteRevisionConflictError extends Error {}
class SiteRevisionNotFoundError extends Error {}

/**
 * Deletes history entries of a scope and answers how many went. A removed Area or Page revision may
 * have been the last to use some Content, which is swept with it; a Page scope left with no revision
 * at all goes too.
 */
async function deleteScopeRevisionsWithDb(
  db: DbQueryable,
  siteId: number,
  scope: { kind: SiteRevisionKind; scopeId: number },
  revisionIds: readonly number[],
) {
  const table = SITE_REVISION_TABLES[scope.kind];
  const removed = await deleteSiteRevisionsWithDb(db, table, scope.scopeId, revisionIds);
  if (table.carriesContent) {
    await deleteOrphanedSiteWidgetContentWithDb(
      db,
      siteId,
      removed.trees.flatMap((tree) => collectRevisionWidgetInstanceIds(tree)),
    );
  }
  if (scope.kind === "page" && removed.deletedCount > 0) {
    await cleanupEmptyPageScopeWithDb(db, scope.scopeId);
  }
  return removed.deletedCount;
}

/**
 * An Area's history is two lists in one table. A delete that names a row of the other half is refused as
 * not found, so a structure list never removes a Module selection nor the other way round.
 */
async function assertRevisionsOfAreaPartWithDb(
  db: DbQueryable,
  scope: ResolvedRevisionScope & { scopeId: number },
  revisionIds: readonly number[],
) {
  if (scope.kind !== "area") {
    return;
  }
  const { rows } = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM phis.site_area_revisions revision
     WHERE revision.area_scope_id = $1
       AND revision.id = ANY($2::int[])
       AND ${areaPartSql("revision", scope.part)}`,
    [scope.scopeId, revisionIds],
  );
  if (Number(rows[0]?.count ?? 0) !== revisionIds.length) {
    throw new SiteRevisionNotFoundError("One or more revisions were not found for the requested scope.");
  }
}

export async function listSiteRevisionHistory(
  siteId: number,
  input: SiteRevisionScopeInput,
): Promise<SiteRevisionHistoryResult> {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("siteId must be a positive integer.");
  }

  const db = getPool();
  const scope = await resolveRevisionScopeWithDb(db, siteId, input);
  const scopeSummary = buildScopeSummary(input, {
    publishedRevisionId: scope.publishedRevisionId,
    workingDraftRevisionId: scope.workingDraftRevisionId,
  });

  if (!scope.scopeId) {
    return {
      scope: scopeSummary,
      rows: [],
    };
  }

  const rows = await listRevisionRowsWithDb(
    db,
    SITE_REVISION_TABLES[scope.kind],
    scope.scopeId,
    scope.kind === "area" ? scope.part : null,
  );
  return {
    scope: scopeSummary,
    rows: mapRevisionRows(rows, input.kind, scope),
  };
}


/**
 * Whether a pointer of the scope still names this revision. An Area has two more, for its Module
 * selection: deleting one of those revisions from history would leave the pointer hanging, and every
 * Module save or Area read after it would throw.
 */
export function isLiveScopeRevision(scope: ResolvedRevisionScope, revisionId: number) {
  return (
    scope.publishedRevisionId === revisionId ||
    scope.workingDraftRevisionId === revisionId ||
    (scope.kind === "area" && scope.otherPartRevisionIds.includes(revisionId))
  );
}

export async function restoreSiteRevision(
  siteId: number,
  input: SiteRevisionScopeInput & {
    revisionId: number;
    createdByUserId?: number | null;
  },
): Promise<RestoreSiteRevisionResult> {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("siteId must be a positive integer.");
  }
  if (!Number.isInteger(input.revisionId) || input.revisionId <= 0) {
    throw new Error("revisionId must be a positive integer.");
  }

  return withTransaction(async (client) => {
    const scope = await resolveRevisionScopeWithDb(client, siteId, input, { forUpdate: true });
    if (!scope.scopeId) {
      throw new SiteRevisionNotFoundError("Revision scope not found.");
    }

    const table = SITE_REVISION_TABLES[scope.kind];
    const revision = await getSiteRevisionByIdWithDb(client, table, input.revisionId);
    if (!revision || revision.scopeId !== scope.scopeId) {
      throw new SiteRevisionNotFoundError(`${table.label} revision not found for the requested scope.`);
    }

    // Pages and Areas keep their Draft metadata in the revision; Navigations and Themes start empty.
    const keepsDraftMeta = scope.kind === "area" || scope.kind === "page";
    // An Area's Modules revision is restored into its Module draft, a structure revision into its
    // structure draft: each half is restored where it is edited, and never into the other.
    const restoresModules = scope.kind === "area" && scope.part === "modules";
    if (scope.kind === "area" && hasPhiFlag(revision.flags, PhiCmsAreaRevisionFlags.Modules) !== restoresModules) {
      throw new SiteRevisionNotFoundError(
        `${restoresModules ? "Area Modules" : "Area structure"} revision not found for the requested scope.`,
      );
    }
    if (restoresModules) {
      const validated = validateCmsAreaModulesRevisionTree(revision.treeJson);
      if (!validated.ok) {
        throw new SiteRevisionConflictError(
          `Area Modules revision #${input.revisionId} cannot be restored. ${(validated.details ?? []).join(" ")}`.trim(),
        );
      }
    }
    const restored = await insertSiteRevisionWithDb(client, table, {
      scopeId: scope.scopeId,
      // A restored Page deletion stays a deletion: the Draft says what publishing it will do.
      flags: PhiCmsRevisionFlags.Draft |
        (scope.kind === "page" && hasPhiFlag(revision.flags, PhiCmsRevisionFlags.Deleted)
          ? PhiCmsRevisionFlags.Deleted
          : 0) |
        (restoresModules ? PhiCmsAreaRevisionFlags.Modules : 0),
      nextNodeSequence: revision.nextNodeSequence,
      treeJson: revision.treeJson,
      message: `Restored from revision #${input.revisionId}`,
      metaJson: keepsDraftMeta
        ? {
            ...revision.metaJson,
            draft: await readRestoredDraftMetaWithDb(client, table, scope.scopeId),
          }
        : null,
      sourceRevisionId: input.revisionId,
      createdByUserId: input.createdByUserId ?? null,
    });
    const newRevisionId = restored.id;
    if (restoresModules) {
      // Only the Area's scope row has this pointer, so it is moved here rather than through the
      // shared pointer statement, which knows the published and the structure draft pointers alone.
      await client.query(
        `UPDATE phis.site_area_scopes
         SET working_module_draft_revision_id = $2, updated_at = NOW()
         WHERE id = $1`,
        [scope.scopeId, newRevisionId],
      );
      await pruneSiteRevisionScopeReferencesWithDb(client, table, scope.scopeId);
    } else {
      // The scope row is held, so the published pointer written back is the one read above.
      await setSiteRevisionScopePointersWithDb(client, table, scope.scopeId, {
        publishedRevisionId: scope.publishedRevisionId,
        workingDraftRevisionId: newRevisionId,
      });
      // Indexed here as a save would, so the delete guard holds what the Draft shows before it is published.
      const targetAreaId = input.kind === "theme"
        ? undefined
        : input.kind === "navigation"
          ? resolvePhisCmsAreaMask(requireSiteNavigationScopeKey(input.key).split(":")[0]!)
          : input.areaMask;
      await replaceSiteRevisionReferencesWithDb(client, table, {
        siteId,
        scopeId: scope.scopeId,
        revisionId: newRevisionId,
        // A target deleted since is left out rather than refusing the restore.
        references: await keepExistingSiteCmsReferenceTargetsWithDb(
          client,
          siteId,
          collectSiteCmsReferences(revision.treeJson, { targetAreaId }),
        ),
      });
    }
    return {
      scope: buildScopeSummary(input, {
        publishedRevisionId: scope.publishedRevisionId,
        workingDraftRevisionId: newRevisionId,
      }),
      restoredFromRevisionId: input.revisionId,
      revisionId: newRevisionId,
    };
  });
}

export async function deleteSiteRevisionHistoryEntry(
  siteId: number,
  input: SiteRevisionScopeInput & {
    revisionId: number;
  },
): Promise<{ scope: SiteRevisionScopeSummary; revisionId: number; deleted: boolean }> {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("siteId must be a positive integer.");
  }
  if (!Number.isInteger(input.revisionId) || input.revisionId <= 0) {
    throw new Error("revisionId must be a positive integer.");
  }

  return withTransaction(async (client) => {
    const scope = await resolveRevisionScopeWithDb(client, siteId, input, { forUpdate: true });
    if (!scope.scopeId) {
      throw new SiteRevisionNotFoundError("Revision scope not found.");
    }
    if (isLiveScopeRevision(scope, input.revisionId)) {
      throw new SiteRevisionConflictError("Active published or draft revisions cannot be deleted.");
    }

    await assertRevisionsOfAreaPartWithDb(client, { ...scope, scopeId: scope.scopeId }, [input.revisionId]);
    const deleted = (await deleteScopeRevisionsWithDb(
      client,
      siteId,
      { kind: scope.kind, scopeId: scope.scopeId },
      [input.revisionId],
    )) > 0;
    if (!deleted) {
      throw new SiteRevisionNotFoundError("Revision not found for the requested scope.");
    }

    await pruneSiteRevisionScopeReferencesWithDb(
      client,
      SITE_REVISION_TABLES[scope.kind],
      scope.scopeId,
    );
    return {
      scope: buildScopeSummary(input, {
        publishedRevisionId: scope.publishedRevisionId,
        workingDraftRevisionId: scope.workingDraftRevisionId,
      }),
      revisionId: input.revisionId,
      deleted: true,
    };
  });
}

export async function deleteSiteRevisionHistoryEntries(
  siteId: number,
  input: SiteRevisionScopeInput & {
    revisionIds: number[];
  },
): Promise<{ scope: SiteRevisionScopeSummary; revisionIds: number[]; deletedCount: number }> {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("siteId must be a positive integer.");
  }
  if (!Array.isArray(input.revisionIds) || input.revisionIds.length === 0) {
    throw new Error("revisionIds must be a non-empty array.");
  }

  const normalizedRevisionIds = [...new Set(input.revisionIds)].filter((value) =>
    Number.isInteger(value) && value > 0,
  );
  if (normalizedRevisionIds.length === 0) {
    throw new Error("revisionIds must be a non-empty array.");
  }

  return withTransaction(async (client) => {
    const scope = await resolveRevisionScopeWithDb(client, siteId, input, { forUpdate: true });
    if (!scope.scopeId) {
      throw new SiteRevisionNotFoundError("Revision scope not found.");
    }

    if (normalizedRevisionIds.some((revisionId) => isLiveScopeRevision(scope, revisionId))) {
      throw new SiteRevisionConflictError("Active published or draft revisions cannot be deleted.");
    }

    await assertRevisionsOfAreaPartWithDb(client, { ...scope, scopeId: scope.scopeId }, normalizedRevisionIds);
    const deletedCount = await deleteScopeRevisionsWithDb(
      client,
      siteId,
      { kind: scope.kind, scopeId: scope.scopeId },
      normalizedRevisionIds,
    );
    if (deletedCount !== normalizedRevisionIds.length) {
      throw new SiteRevisionNotFoundError("One or more revisions were not found for the requested scope.");
    }

    await pruneSiteRevisionScopeReferencesWithDb(
      client,
      SITE_REVISION_TABLES[scope.kind],
      scope.scopeId,
    );
    return {
      scope: buildScopeSummary(input, {
        publishedRevisionId: scope.publishedRevisionId,
        workingDraftRevisionId: scope.workingDraftRevisionId,
      }),
      revisionIds: normalizedRevisionIds,
      deletedCount,
    };
  });
}

export function isSiteRevisionConflictError(error: unknown) {
  return error instanceof SiteRevisionConflictError;
}

export function isSiteRevisionNotFoundError(error: unknown) {
  return error instanceof SiteRevisionNotFoundError;
}

export function buildSiteNavigationScopeKeyFromArea(areaMask: number, navKey: string) {
  return `${resolvePhisCmsAreaKey(areaMask)}:${normalizeNavigationKeyPart(navKey)}`;
}
