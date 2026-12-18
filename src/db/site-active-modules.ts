import "server-only";

import type { PoolClient } from "pg";

import { getPool } from "@/lib/db";
import { listPhiSiteActiveModuleIdsWithDb } from "./site-active-module-ids.mts";

export { listPhiSiteActiveModuleIdsWithDb };

type DbQueryable = Pick<PoolClient, "query">;

export async function listPhiSiteActiveModuleIds(siteId: number) {
  return listPhiSiteActiveModuleIdsWithDb(getPool(), siteId);
}

/**
 * The active Module a key belongs to, or `null` when no active Module owns it.
 *
 * A key is `<module id>/<key>`, so ownership is a prefix and nothing has to be parsed: the longest
 * active id the key starts with is its owner. Longest wins because ids nest -- a Site running both
 * `@acme/shop/modules/shop` and a hypothetical `@acme/shop/modules/shop-admin` must not have one answer
 * for the other's keys.
 *
 * The trailing separator is what keeps `@acme/shop/modules/shop-admin/x` from being read as a key of
 * `@acme/shop/modules/shop`, and the remainder must be non-empty so a bare Module id is not a key.
 */
export function resolvePhiUserStateKeyOwner(
  key: string,
  activeModuleIds: readonly string[],
): string | null {
  let owner: string | null = null;
  for (const moduleId of activeModuleIds) {
    if (!key.startsWith(`${moduleId}/`) || key.length <= moduleId.length + 1) {
      continue;
    }
    if (!owner || moduleId.length > owner.length) {
      owner = moduleId;
    }
  }
  return owner;
}

/**
 * The Areas of a Site whose published Module selection runs one Module, as their visibility bits
 * (`area_id`). One statement for every Area, so a caller deciding for several people asks it once.
 */
export async function listPhiAreasRunningModuleWithDb(
  db: DbQueryable,
  siteId: number,
  moduleId: string,
): Promise<number[]> {
  const { rows } = await db.query<{ area_id: number }>(
    `SELECT scope.area_id
     FROM phis.site_area_scopes scope
     JOIN phis.site_area_revisions revision ON revision.id = scope.published_modules_revision_id
     WHERE scope.site_id = $1
       AND jsonb_typeof(revision.tree_json #> '{preset,config,modules,runtimeModules}') = 'array'
       AND (revision.tree_json #> '{preset,config,modules,runtimeModules}') ? $2
     ORDER BY scope.area_id`,
    [siteId, moduleId],
  );
  return rows.map((row) => row.area_id);
}
