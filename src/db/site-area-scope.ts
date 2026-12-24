import type { PoolClient } from "pg";

import { phiPrepared } from "@/lib/db-prepared";

/* A Site's stored Area scope: the row's columns, its record and the read of one. */

type DbQueryable = Pick<PoolClient, "query">;

export type SiteAreaScopeRecord = {
  id: number;
  siteId: number;
  areaMask: number;
  /** The structure: Regions, Layouts, Widgets, Overlays and `config.shell`, under a `sourcePreset`. */
  publishedRevisionId: number | null;
  workingDraftRevisionId: number | null;
  /** The Module selection, drafted and published apart from the structure in Modules revisions. */
  workingModuleDraftRevisionId: number | null;
  publishedModulesRevisionId: number | null;
  /** What each half has put forward for release (CONTENT.md, Submission). */
  submittedRevisionId: number | null;
  submittedModuleRevisionId: number | null;
};

export type SiteAreaScopeRow = {
  id: number;
  site_id: number;
  area_id: number;
  published_revision_id: number | null;
  working_draft_revision_id: number | null;
  working_module_draft_revision_id: number | null;
  published_modules_revision_id: number | null;
  submitted_revision_id: number | null;
  submitted_module_revision_id: number | null;
};

export const SITE_AREA_SCOPE_COLUMNS = `id, site_id, area_id, published_revision_id, working_draft_revision_id,
            working_module_draft_revision_id, published_modules_revision_id, submitted_revision_id,
            submitted_module_revision_id`;

export function mapSiteAreaScopeRow(row: SiteAreaScopeRow): SiteAreaScopeRecord {
  return {
    id: row.id,
    siteId: row.site_id,
    areaMask: row.area_id,
    publishedRevisionId: row.published_revision_id,
    workingDraftRevisionId: row.working_draft_revision_id,
    workingModuleDraftRevisionId: row.working_module_draft_revision_id,
    publishedModulesRevisionId: row.published_modules_revision_id,
    submittedRevisionId: row.submitted_revision_id,
    submittedModuleRevisionId: row.submitted_module_revision_id,
  };
}

export async function getSiteAreaScopeWithDb(
  db: DbQueryable,
  siteId: number,
  areaMask: number,
  options?: { forUpdate?: boolean },
): Promise<SiteAreaScopeRecord | null> {
  const { rows } = await db.query<SiteAreaScopeRow>(phiPrepared(
    `SELECT ${SITE_AREA_SCOPE_COLUMNS}
     FROM phis.site_area_scopes
     WHERE site_id = $1
       AND area_id = $2
     LIMIT 1
     ${options?.forUpdate ? "FOR UPDATE" : ""}`,
    [siteId, areaMask],
  ));

  const row = rows[0];
  return row ? mapSiteAreaScopeRow(row) : null;
}
