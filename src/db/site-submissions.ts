import "server-only";

import type { PoolClient } from "pg";

import { getSiteAreaScopeWithDb } from "@/db/site-area-scope";
import {
  readSiteContentPerson,
  siteContentPersonSql,
  toSiteContentIso,
  type SiteContentPerson,
  type SiteContentPersonColumns,
} from "@/db/site-content-people";
import { requireSiteNavigationScopeKey } from "@/db/site-navigation";
import { getSitePageScopeWithDb, type SitePageScopeAddress } from "@/db/site-page-scope.mts";
import {
  getSiteKeyedScopeWithDb,
  getSiteRevisionByIdWithDb,
  setSiteRevisionScopePointersWithDb,
  SITE_REVISION_TABLES,
  SiteCmsDraftConflictError,
  type SiteRevisionTable,
} from "@/db/site-revision-scopes";
import { normalizeSiteThemeScopeKey } from "@/db/site-theme";
import {
  SiteSubmissionChangedError,
  submitSiteTreeTextsWithDb,
  withdrawSiteTreeTextsWithDb,
  type SitePublishedText,
} from "@/db/site-tree-texts";
import { getPool, withTransaction } from "@/lib/db";
import { hasPhiFlag } from "@/lib/helpers/flags";
import { normalizeSiteCmsPath } from "@/lib/helpers/cms-path";
import { PhiCmsRevisionFlags } from "@phis/contracts/cms";

/*
 * Putting a Working Draft forward for release and taking it back (CONTENT.md, Submission).
 *
 * The scope points at the submitted revision; a save of a Page's or an Area's draft after that writes a new
 * revision, so the submitted one stays as it was put forward. Who and when are in its `meta_json.submitted`.
 */

type DbQueryable = Pick<PoolClient, "query">;

/** What a draft read says about the submission standing on its scope. */
export type SiteSubmission = { revisionId: number; at: string; by: SiteContentPerson | null };

export type SiteSubmissionTarget =
  | { kind: "page"; areaMask: number; address: SitePageScopeAddress }
  | { kind: "area"; areaMask: number; sourcePreset: { ownerModuleId: string; presetKey: string } }
  | { kind: "modules"; areaMask: number }
  | { kind: "navigation"; key: string }
  | { kind: "theme"; key?: string | null };

export type SiteSubmitResult = { revisionId: number; contents: SitePublishedText[] };

type LockedScope = {
  table: SiteRevisionTable;
  scopeId: number;
  /** The revision a submission may name now, or null where nothing waits. */
  submittable: number | null;
  publishedRevisionId: number | null;
  workingDraftRevisionId: number | null;
  submittedRevisionId: number | null;
};

async function lockScopeWithDb(
  db: DbQueryable,
  siteId: number,
  target: SiteSubmissionTarget,
): Promise<LockedScope | null> {
  if (target.kind === "page") {
    const scope = await getSitePageScopeWithDb(db, siteId, target.areaMask, target.address, { forUpdate: true });
    return scope && {
      table: SITE_REVISION_TABLES.page,
      scopeId: scope.id,
      // A rename writes no revision: such a Page is submitted with its published one.
      submittable: scope.workingDraftRevisionId ?? (scope.draftPath != null ? scope.publishedRevisionId : null),
      publishedRevisionId: scope.publishedRevisionId,
      workingDraftRevisionId: scope.workingDraftRevisionId,
      submittedRevisionId: scope.submittedRevisionId,
    };
  }
  if (target.kind === "area" || target.kind === "modules") {
    const scope = await getSiteAreaScopeWithDb(db, siteId, target.areaMask, { forUpdate: true });
    if (!scope) return null;
    const modules = target.kind === "modules";
    const draft = modules ? scope.workingModuleDraftRevisionId : scope.workingDraftRevisionId;
    return {
      table: SITE_REVISION_TABLES.area,
      scopeId: scope.id,
      submittable: draft,
      publishedRevisionId: modules ? scope.publishedModulesRevisionId : scope.publishedRevisionId,
      workingDraftRevisionId: draft,
      submittedRevisionId: modules ? scope.submittedModuleRevisionId : scope.submittedRevisionId,
    };
  }
  const table = SITE_REVISION_TABLES[target.kind];
  const key = target.kind === "navigation"
    ? requireSiteNavigationScopeKey(target.key)
    : normalizeSiteThemeScopeKey(target.key);
  const scope = await getSiteKeyedScopeWithDb(db, table, siteId, key, { forUpdate: true });
  return scope && {
    table,
    scopeId: scope.id,
    submittable: scope.workingDraftRevisionId,
    publishedRevisionId: scope.publishedRevisionId,
    workingDraftRevisionId: scope.workingDraftRevisionId,
    submittedRevisionId: scope.submittedRevisionId,
  };
}

async function setSubmittedPointerWithDb(
  db: DbQueryable,
  target: SiteSubmissionTarget,
  scope: LockedScope,
  revisionId: number | null,
) {
  // The Module selection has a column of its own, and its revisions index no references.
  if (target.kind === "modules") {
    await db.query(
      `UPDATE phis.site_area_scopes SET submitted_module_revision_id = $2, updated_at = NOW() WHERE id = $1`,
      [scope.scopeId, revisionId],
    );
    return;
  }
  await setSiteRevisionScopePointersWithDb(db, scope.table, scope.scopeId, {
    publishedRevisionId: scope.publishedRevisionId,
    workingDraftRevisionId: scope.workingDraftRevisionId,
    submittedRevisionId: revisionId,
  });
}

/**
 * Submits the named revision -- the open Working Draft, or a Page's published revision while only a new
 * address waits -- with the current version of every text of its tree that differs from the published one.
 * A new submission replaces the old one.
 */
export async function submitSiteRevision(
  siteId: number,
  input: SiteSubmissionTarget & { revisionId: number; userId: number | null },
): Promise<SiteSubmitResult> {
  return withTransaction(async (client) => {
    const scope = await lockScopeWithDb(client, siteId, input);
    if (!scope || scope.submittable !== input.revisionId) {
      throw new SiteCmsDraftConflictError(
        `Revision #${input.revisionId} is not waiting to be submitted. Reload and try again.`,
      );
    }
    const revision = await getSiteRevisionByIdWithDb(client, scope.table, input.revisionId);
    if (!revision || revision.scopeId !== scope.scopeId) {
      throw new SiteCmsDraftConflictError(`Revision #${input.revisionId} no longer exists.`);
    }
    if (input.kind === "area" && !matchesSourcePreset(revision.treeJson, input.sourcePreset)) {
      throw new Error("Area draft preset identity does not match the requested scope.");
    }

    let contents: SitePublishedText[] = [];
    if (input.kind === "page" || input.kind === "area") {
      const treeOf = async (revisionId: number | null) => revisionId == null
        ? null
        : (await getSiteRevisionByIdWithDb(client, scope.table, revisionId))?.treeJson ?? null;
      contents = await submitSiteTreeTextsWithDb(client, siteId, {
        tree: revision.treeJson,
        previousSubmittedTree: await treeOf(scope.submittedRevisionId),
        publishedTree: await treeOf(scope.publishedRevisionId),
        deleted: hasPhiFlag(revision.flags, PhiCmsRevisionFlags.Deleted) && input.kind === "page",
      });
    }
    await client.query(
      `UPDATE phis.${scope.table.revisionTable}
       SET meta_json = meta_json || jsonb_build_object(
             'submitted', jsonb_build_object('at', NOW(), 'byUserId', $2::int)
           )
       WHERE id = $1`,
      [revision.id, input.userId],
    );
    await setSubmittedPointerWithDb(client, input, scope, revision.id);
    return { revisionId: revision.id, contents };
  });
}

/**
 * Takes a submission back: the pointer and the submissions of the texts in that tree. Answers false where
 * nothing is submitted; another submission than the named one is refused.
 */
export async function withdrawSiteRevisionSubmission(
  siteId: number,
  input: SiteSubmissionTarget & { revisionId: number },
): Promise<{ withdrawn: boolean }> {
  return withTransaction(async (client) => {
    const scope = await lockScopeWithDb(client, siteId, input);
    if (!scope || scope.submittedRevisionId == null) {
      return { withdrawn: false };
    }
    if (scope.submittedRevisionId !== input.revisionId) {
      throw new SiteSubmissionChangedError();
    }
    if (input.kind === "page" || input.kind === "area") {
      const revision = await getSiteRevisionByIdWithDb(client, scope.table, scope.submittedRevisionId);
      await withdrawSiteTreeTextsWithDb(client, siteId, revision?.treeJson ?? null);
    }
    await setSubmittedPointerWithDb(client, input, scope, null);
    return { withdrawn: true };
  });
}

function matchesSourcePreset(
  treeJson: Record<string, unknown>,
  sourcePreset: { ownerModuleId: string; presetKey: string },
) {
  const stored = treeJson.sourcePreset as { ownerModuleId?: unknown; presetKey?: unknown } | null | undefined;
  return stored?.ownerModuleId === sourcePreset.ownerModuleId && stored?.presetKey === sourcePreset.presetKey;
}

/** The submission standing on one scope, in one statement; what every draft read answers beside the draft. */
export async function readSiteSubmission(
  siteId: number,
  target: SiteSubmissionTarget,
): Promise<SiteSubmission | null> {
  const person = siteContentPersonSql("(r.meta_json #>> '{submitted,byUserId}')::int");
  const params: unknown[] = [siteId];
  const bind = (value: unknown) => `$${params.push(value)}`;
  let table: SiteRevisionTable;
  let pointer = "submitted_revision_id";
  const where: string[] = [];
  if (target.kind === "page") {
    table = SITE_REVISION_TABLES.page;
    where.push(`s.area_id = ${bind(target.areaMask)}`);
    where.push(target.address.kind === "path"
      ? `s.path = ${bind(normalizeSiteCmsPath(target.address.path))}`
      : `s.owner_module_id = ${bind(target.address.ownerModuleId)} AND s.preset_key = ${bind(target.address.presetKey)}`);
  } else if (target.kind === "area" || target.kind === "modules") {
    table = SITE_REVISION_TABLES.area;
    where.push(`s.area_id = ${bind(target.areaMask)}`);
    if (target.kind === "modules") {
      pointer = "submitted_module_revision_id";
    } else {
      where.push(`r.tree_json #>> '{sourcePreset,ownerModuleId}' = ${bind(target.sourcePreset.ownerModuleId)}`);
      where.push(`r.tree_json #>> '{sourcePreset,presetKey}' = ${bind(target.sourcePreset.presetKey)}`);
    }
  } else {
    table = SITE_REVISION_TABLES[target.kind];
    where.push(`s.key = ${bind(target.kind === "navigation"
      ? requireSiteNavigationScopeKey(target.key)
      : normalizeSiteThemeScopeKey(target.key))}`);
  }
  const { rows } = await getPool().query<SiteContentPersonColumns & { id: number; submitted_at: string }>(
    `SELECT r.id, r.meta_json #>> '{submitted,at}' AS submitted_at, ${person.columns}
     FROM phis.${table.scopeTable} s
     JOIN phis.${table.revisionTable} r ON r.id = s.${pointer}
     ${person.joins}
     WHERE s.site_id = $1 AND ${where.join(" AND ")}`,
    params,
  );
  const row = rows[0];
  return row
    ? { revisionId: row.id, at: toSiteContentIso(row.submitted_at), by: readSiteContentPerson(row) }
    : null;
}

/** The submissions of several Areas, structure and Module selection, in one statement. */
export async function readSiteAreaSubmissions(siteId: number, areaMasks: readonly number[]) {
  const person = siteContentPersonSql("(r.meta_json #>> '{submitted,byUserId}')::int");
  const { rows } = await getPool().query<SiteContentPersonColumns & {
    area_id: number;
    part: "structure" | "modules";
    id: number;
    submitted_at: string;
    owner_module_id: string | null;
    preset_key: string | null;
  }>(
    `SELECT s.area_id, part.part, r.id, r.meta_json #>> '{submitted,at}' AS submitted_at,
            r.tree_json #>> '{sourcePreset,ownerModuleId}' AS owner_module_id,
            r.tree_json #>> '{sourcePreset,presetKey}' AS preset_key,
            ${person.columns}
     FROM phis.site_area_scopes s
     CROSS JOIN LATERAL (
       VALUES ('structure', s.submitted_revision_id), ('modules', s.submitted_module_revision_id)
     ) AS part(part, revision_id)
     JOIN phis.site_area_revisions r ON r.id = part.revision_id
     ${person.joins}
     WHERE s.site_id = $1 AND s.area_id = ANY($2::int[])`,
    [siteId, areaMasks],
  );
  return rows.map((row) => ({
    areaMask: row.area_id,
    part: row.part,
    sourcePreset: { ownerModuleId: row.owner_module_id, presetKey: row.preset_key },
    submission: {
      revisionId: row.id,
      at: toSiteContentIso(row.submitted_at),
      by: readSiteContentPerson(row),
    } satisfies SiteSubmission,
  }));
}
