import type { PoolClient } from "pg";

type DbQueryable = Pick<PoolClient, "query">;

/**
 * The Module ids a Site currently runs, across every published Area.
 *
 * Read rather than materialized, unlike Media availability and thread kinds: those are capabilities a
 * Site advertises and writes to a configuration row on publish, while this answers one question at the
 * moment it is asked -- may this key be written. A stored copy would be a second truth to keep in step
 * with the publish that already changed the first one.
 *
 * The union crosses Areas on purpose. Activation is stored per Area because a Module is placed per Area,
 * but what a person decided about a Module is theirs on this Site: a card dismissed in App stays
 * dismissed when the same Module draws it in Admin. Asking per Area would make the answer depend on
 * which Area the request happened to come from, which is not a property of the decision.
 *
 * Only published revisions count. A Module switched on in a draft is not running yet, and a Site whose
 * draft is mid-edit must not start accepting writes for it.
 */
export async function listPhiSiteActiveModuleIdsWithDb(
  db: DbQueryable,
  siteId: number,
): Promise<string[]> {
  const { rows } = await db.query<{ module_ids: unknown }>(
    `SELECT revision.tree_json #> '{preset,config,modules,runtimeModules}' AS module_ids
     FROM phis.site_area_scopes scope
     JOIN phis.site_area_revisions revision ON revision.id = scope.published_modules_revision_id
     WHERE scope.site_id = $1`,
    [siteId],
  );

  const union = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row.module_ids)) {
      continue;
    }
    for (const moduleId of row.module_ids) {
      if (typeof moduleId === "string" && moduleId.trim()) {
        union.add(moduleId.trim());
      }
    }
  }
  return [...union].sort();
}
