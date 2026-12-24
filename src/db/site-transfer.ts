import "server-only";

import type { PoolClient } from "pg";

import { PhisMediaSpaceKind } from "@/lib/constants/media-space-kinds";
import { getPool } from "@/lib/db";
import { SITE_CONTENT_FLAG_WITHDRAWN } from "@/db/site-content";

/*
 * The reads behind `phis site export|import` (src/lib/site-transfer): one statement per kind of scope,
 * one for the content a set of Widgets shows, one for the Assets and Pages the trees point at. The
 * writes are not here -- an import writes through the Builder's own save and publish functions -- but for
 * taking back a Page scope an import created and could not fill (`deleteSiteTransferEmptyPageScopeWithDb`).
 */

type DbQueryable = Pick<PoolClient, "query">;

export type SiteTransferAreaScopeRow = {
  scopeId: number;
  areaId: number;
  publishedRevisionId: number | null;
  publishedTree: Record<string, unknown> | null;
  workingDraftRevisionId: number | null;
  publishedModulesRevisionId: number | null;
  publishedModulesTree: Record<string, unknown> | null;
  workingModuleDraftRevisionId: number | null;
};

export async function readSiteTransferAreaScopesWithDb(db: DbQueryable, siteId: number) {
  const { rows } = await db.query<{
    id: number;
    area_id: number;
    published_revision_id: number | null;
    published_tree: Record<string, unknown> | null;
    working_draft_revision_id: number | null;
    published_modules_revision_id: number | null;
    published_modules_tree: Record<string, unknown> | null;
    working_module_draft_revision_id: number | null;
  }>(
    `SELECT s.id, s.area_id, s.published_revision_id, structure.tree_json AS published_tree,
            s.working_draft_revision_id, s.published_modules_revision_id,
            modules.tree_json AS published_modules_tree, s.working_module_draft_revision_id
     FROM phis.site_area_scopes s
     LEFT JOIN phis.site_area_revisions structure ON structure.id = s.published_revision_id
     LEFT JOIN phis.site_area_revisions modules ON modules.id = s.published_modules_revision_id
     WHERE s.site_id = $1
     ORDER BY s.area_id`,
    [siteId],
  );
  return rows.map((row): SiteTransferAreaScopeRow => ({
    scopeId: row.id,
    areaId: row.area_id,
    publishedRevisionId: row.published_revision_id,
    publishedTree: row.published_tree,
    workingDraftRevisionId: row.working_draft_revision_id,
    publishedModulesRevisionId: row.published_modules_revision_id,
    publishedModulesTree: row.published_modules_tree,
    workingModuleDraftRevisionId: row.working_module_draft_revision_id,
  }));
}

export type SiteTransferPageScopeRow = {
  scopeId: number;
  areaId: number;
  path: string | null;
  ownerModuleId: string | null;
  presetKey: string | null;
  tombstoned: boolean;
  publishedRevisionId: number | null;
  publishedTree: Record<string, unknown> | null;
  workingDraftRevisionId: number | null;
};

export async function readSiteTransferPageScopesWithDb(db: DbQueryable, siteId: number) {
  const { rows } = await db.query<{
    id: number;
    area_id: number;
    path: string | null;
    owner_module_id: string | null;
    preset_key: string | null;
    tombstoned: boolean;
    published_revision_id: number | null;
    published_tree: Record<string, unknown> | null;
    working_draft_revision_id: number | null;
  }>(
    `SELECT s.id, s.area_id, s.path, s.owner_module_id, s.preset_key, s.tombstoned_at IS NOT NULL AS tombstoned,
            s.published_revision_id, r.tree_json AS published_tree, s.working_draft_revision_id
     FROM phis.site_page_scopes s
     LEFT JOIN phis.site_page_revisions r ON r.id = s.published_revision_id
     WHERE s.site_id = $1
     ORDER BY s.area_id, s.id`,
    [siteId],
  );
  return rows.map((row): SiteTransferPageScopeRow => ({
    scopeId: row.id,
    areaId: row.area_id,
    path: row.path,
    ownerModuleId: row.owner_module_id,
    presetKey: row.preset_key,
    tombstoned: row.tombstoned,
    publishedRevisionId: row.published_revision_id,
    publishedTree: row.published_tree,
    workingDraftRevisionId: row.working_draft_revision_id,
  }));
}

export type SiteTransferKeyedScopeRow = {
  scopeId: number;
  key: string;
  label: string | null;
  publishedRevisionId: number | null;
  publishedTree: Record<string, unknown> | null;
  /** Navigations only: the node sequence the published revision reached. */
  publishedNextNodeSequence: number | null;
  workingDraftRevisionId: number | null;
};

export async function readSiteTransferKeyedScopesWithDb(
  db: DbQueryable,
  siteId: number,
  kind: "navigation" | "theme",
) {
  const scopes = kind === "navigation" ? "phis.site_nav_scopes" : "phis.site_theme_scopes";
  const revisions = kind === "navigation" ? "phis.site_nav_revisions" : "phis.site_theme_revisions";
  const sequence = kind === "navigation" ? "r.next_node_sequence" : "NULL::bigint";
  const { rows } = await db.query<{
    id: number;
    key: string;
    label: string | null;
    published_revision_id: number | null;
    published_tree: Record<string, unknown> | null;
    next_node_sequence: string | number | null;
    working_draft_revision_id: number | null;
  }>(
    `SELECT s.id, s.key, s.label, s.published_revision_id, r.tree_json AS published_tree,
            ${sequence} AS next_node_sequence, s.working_draft_revision_id
     FROM ${scopes} s
     LEFT JOIN ${revisions} r ON r.id = s.published_revision_id
     WHERE s.site_id = $1
     ORDER BY s.key`,
    [siteId],
  );
  return rows.map((row): SiteTransferKeyedScopeRow => ({
    scopeId: row.id,
    key: row.key,
    label: row.label,
    publishedRevisionId: row.published_revision_id,
    publishedTree: row.published_tree,
    publishedNextNodeSequence: row.next_node_sequence == null ? null : Number(row.next_node_sequence),
    workingDraftRevisionId: row.working_draft_revision_id,
  }));
}

/**
 * Which of `revisionIds` are revisions of the Site, in the table of the kind named. A draft-origin id
 * minted under one of them was minted on this Site; an import into the Site it came from keeps it.
 */
export async function readSiteTransferSiteRevisionIdsWithDb(
  db: DbQueryable,
  kind: "area" | "page" | "navigation",
  siteId: number,
  revisionIds: readonly number[],
) {
  if (revisionIds.length === 0) return new Set<number>();
  const [revisions, column, scopes] = kind === "area"
    ? ["phis.site_area_revisions", "area_scope_id", "phis.site_area_scopes"]
    : kind === "page"
      ? ["phis.site_page_revisions", "page_scope_id", "phis.site_page_scopes"]
      : ["phis.site_nav_revisions", "nav_scope_id", "phis.site_nav_scopes"];
  const { rows } = await db.query<{ id: number }>(
    `SELECT r.id FROM ${revisions} r JOIN ${scopes} s ON s.id = r.${column}
     WHERE s.site_id = $1 AND r.id = ANY($2::int[])`,
    [siteId, [...new Set(revisionIds)]],
  );
  return new Set(rows.map((row) => row.id));
}

/** What the origin mark is computed from (`computePhisSiteTransferOrigin`). */
export async function readSiteTransferOriginSourceWithDb(db: DbQueryable, siteId: number) {
  const { rows } = await db.query<{ id: number; key: string; created_at: Date }>(
    `SELECT id, key, created_at FROM phis.sites WHERE id = $1`,
    [siteId],
  );
  const row = rows[0];
  return row ? { id: row.id, key: row.key, createdAt: row.created_at.toISOString() } : null;
}

/**
 * The value of each bound Widget's content: the source text for text, HTML and Markdown, the Asset id for
 * an asset, `null` for one that shows no image. The published version where there is one, else the current one, marked as not published -- and as
 * withdrawn where a Publisher took it off the live Site.
 */
export async function readSiteTransferContentWithDb(
  db: DbQueryable,
  siteId: number,
  bindings: ReadonlyArray<{ instanceId: string; storage: "text" | "html" | "markdown" | "asset" }>,
) {
  const values = new Map<string, { value: string | number | null; published: boolean; withdrawn: boolean }>();
  if (bindings.length === 0) return values;
  const storageById = new Map(bindings.map((binding) => [binding.instanceId, binding.storage]));
  const { rows } = await db.query<{
    instance_id: string;
    published: boolean;
    withdrawn: boolean;
    asset_id: number | null;
    field_name: string | null;
    msg: string | null;
  }>(
    `SELECT c.instance_id, c.published_version_id IS NOT NULL AS published,
            c.published_version_id IS NULL AND (c.flags & $3::int) <> 0 AS withdrawn, v.asset_id, xt.field_name, msg.msg
     FROM phis.site_content c
     JOIN phis.site_content_versions v ON v.id = COALESCE(c.published_version_id, c.current_version_id)
     LEFT JOIN phis.site_content_version_text xt ON xt.version_id = v.id
     LEFT JOIN phis.tr_site_msg msg ON msg.id = xt.msg_id
     WHERE c.site_id = $1
       AND c.instance_id = ANY($2::varchar[])`,
    [siteId, [...storageById.keys()], SITE_CONTENT_FLAG_WITHDRAWN],
  );
  for (const row of rows) {
    const storage = storageById.get(row.instance_id);
    if (storage === "asset") {
      values.set(row.instance_id, { value: row.asset_id, published: row.published, withdrawn: row.withdrawn });
    } else if (storage && row.field_name === storage && row.msg != null) {
      values.set(row.instance_id, { value: row.msg, published: row.published, withdrawn: row.withdrawn });
    }
  }
  return values;
}

export type SiteTransferPlacedContentRow = {
  instanceId: string;
  /** `site_content.type`, which says how the value is stored. */
  type: number;
  meta: unknown;
  published: boolean;
  withdrawn: boolean;
  assetId: number | null;
  /** The text fields of the version by name; empty for an asset. */
  texts: Record<string, string>;
};

/**
 * The content of the Site's Widgets with its value and where it is shown, in one statement: of these
 * instances, or (`null`) every one filed under a Module's Page or an Area. The version is the published
 * one where there is one, else the current one, as for the content of a tree.
 */
export async function readSiteTransferPlacedContentWithDb(
  db: DbQueryable,
  siteId: number,
  types: readonly number[],
  instanceIds: readonly string[] | null,
) {
  if (instanceIds != null && instanceIds.length === 0) return [] as SiteTransferPlacedContentRow[];
  const { rows } = await db.query<{
    instance_id: string;
    type: number;
    meta: unknown;
    published: boolean;
    withdrawn: boolean;
    asset_id: number | null;
    texts: Record<string, string> | null;
  }>(
    `SELECT c.instance_id, c.type, c.meta, c.published_version_id IS NOT NULL AS published,
            c.published_version_id IS NULL AND (c.flags & $2::int) <> 0 AS withdrawn, v.asset_id,
            (SELECT jsonb_object_agg(xt.field_name, msg.msg)
             FROM phis.site_content_version_text xt
             JOIN phis.tr_site_msg msg ON msg.id = xt.msg_id
             WHERE xt.version_id = v.id) AS texts
     FROM phis.site_content c
     JOIN phis.site_content_versions v ON v.id = COALESCE(c.published_version_id, c.current_version_id)
     WHERE c.site_id = $1
       AND c.instance_id IS NOT NULL
       AND c.type = ANY($3::smallint[])
       AND (c.instance_id = ANY($4::varchar[])
         OR ($4::varchar[] IS NULL AND (c.meta->'place'->>'scope' = 'area' OR c.meta->'place'->>'ownerModuleId' IS NOT NULL)))`,
    [siteId, SITE_CONTENT_FLAG_WITHDRAWN, types, instanceIds],
  );
  return rows.map((row): SiteTransferPlacedContentRow => ({
    instanceId: row.instance_id,
    type: row.type,
    meta: row.meta,
    published: row.published,
    withdrawn: row.withdrawn,
    assetId: row.asset_id,
    texts: row.texts ?? {},
  }));
}

/** The source text of Site messages, by id: a Page's title and description. */
export async function readSiteTransferMessagesWithDb(db: DbQueryable, siteId: number, msgIds: readonly number[]) {
  if (msgIds.length === 0) return new Map<number, string>();
  const { rows } = await db.query<{ id: number; msg: string }>(
    `SELECT id, msg FROM phis.tr_site_msg WHERE site_id = $1 AND id = ANY($2::int[])`,
    [siteId, [...new Set(msgIds)]],
  );
  return new Map(rows.map((row) => [row.id, row.msg]));
}

/** Every message of the Site's own store with what it answers per locale. */
export async function readSiteTransferTranslationsWithDb(db: DbQueryable, siteId: number) {
  const { rows } = await db.query<{ ctx: string; msg: string; translations: Record<string, string> | null }>(
    `SELECT m.ctx, m.msg,
            (SELECT jsonb_object_agg(l.locale, l.translation) FROM phis.tr_site_lang l WHERE l.msg_id = m.id)
              AS translations
     FROM phis.tr_site_msg m
     WHERE m.site_id = $1`,
    [siteId],
  );
  return rows.map((row) => ({ ctx: row.ctx, msg: row.msg, translations: row.translations ?? {} }));
}

export type SiteTransferAssetRow = {
  id: number;
  /** `site`, `group:<key>`, `addon:<id>`, or `user` for a person's own Space. */
  space: string;
  folder: string;
  name: string;
  checksum: string | null;
};

const ASSET_IDENTITY_SELECT = `
  WITH RECURSIVE folder_paths AS (
    SELECT f.id, f.parent_id, f.name::text AS path
    FROM phis.media_folders f
    WHERE f.site_id = $1 AND f.parent_id IS NULL
    UNION ALL
    SELECT child.id, child.parent_id, parent.path || '/' || child.name
    FROM phis.media_folders child
    JOIN folder_paths parent ON parent.id = child.parent_id
    WHERE child.site_id = $1
  )
  SELECT a.id,
         CASE sp.kind
           WHEN ${PhisMediaSpaceKind.Site} THEN 'site'
           WHEN ${PhisMediaSpaceKind.Group} THEN 'group:' || COALESCE(g.key, '')
           WHEN ${PhisMediaSpaceKind.Addon} THEN 'addon:' || COALESCE(sp.addon_id, '')
           ELSE 'user'
         END AS space,
         COALESCE(fp.path, '') AS folder,
         a.original_name AS name,
         CASE WHEN a.checksum_value IS NULL THEN NULL ELSE a.checksum_algorithm || ':' || a.checksum_value END
           AS checksum
  FROM phis.media_assets a
  JOIN phis.media_spaces sp ON sp.id = a.space_id AND sp.site_id = a.site_id
  LEFT JOIN phis.site_groups g ON g.id = sp.group_id
  LEFT JOIN folder_paths fp ON fp.id = a.folder_id
  WHERE a.site_id = $1`;

/** Where each of these Assets is: its Space, folder path, file name and checksum. */
export async function readSiteTransferAssetIdentitiesWithDb(db: DbQueryable, siteId: number, assetIds: readonly number[]) {
  if (assetIds.length === 0) return [] as SiteTransferAssetRow[];
  const { rows } = await db.query<SiteTransferAssetRow>(
    `${ASSET_IDENTITY_SELECT} AND a.id = ANY($2::int[]) ORDER BY a.id`,
    [siteId, [...new Set(assetIds)]],
  );
  return rows;
}

/** The Assets of the Site that carry one of these file names, with where each is. */
export async function findSiteTransferAssetsByNameWithDb(db: DbQueryable, siteId: number, names: readonly string[]) {
  if (names.length === 0) return [] as SiteTransferAssetRow[];
  const { rows } = await db.query<SiteTransferAssetRow>(
    `${ASSET_IDENTITY_SELECT} AND a.original_name = ANY($2::varchar[]) ORDER BY a.id`,
    [siteId, [...new Set(names)]],
  );
  return rows;
}

export type SiteTransferSettingsRow = {
  name: string;
  supportEmail: string;
  timeZone: string;
  defaultLocale: string;
  availableLocales: string[];
};

export async function readSiteTransferSettingsWithDb(db: DbQueryable, siteId: number) {
  const { rows } = await db.query<{
    name: string;
    support_email: string;
    time_zone: string;
    default_locale: string;
    available_locales: string[] | null;
  }>(
    `SELECT name, support_email, time_zone, default_locale, available_locales FROM phis.sites WHERE id = $1`,
    [siteId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    name: row.name,
    supportEmail: row.support_email,
    timeZone: row.time_zone,
    defaultLocale: row.default_locale,
    availableLocales: row.available_locales ?? [row.default_locale],
  } satisfies SiteTransferSettingsRow;
}

/** One structure or Modules revision of a Site's Area: which half it is, and the shell it stands on. */
export async function readSiteTransferAreaRevisionWithDb(db: DbQueryable, siteId: number, areaMask: number, revisionId: number) {
  const { rows } = await db.query<{ flags: number; source_preset: Record<string, unknown> | null }>(
    `SELECT r.flags, r.tree_json->'sourcePreset' AS source_preset
     FROM phis.site_area_revisions r
     JOIN phis.site_area_scopes s ON s.id = r.area_scope_id
     WHERE s.site_id = $1 AND s.area_id = $2 AND r.id = $3`,
    [siteId, areaMask, revisionId],
  );
  const row = rows[0];
  return row ? { flags: row.flags, sourcePreset: row.source_preset } : null;
}

/**
 * `body` on one connection in a read-only REPEATABLE READ transaction: every statement of an export reads
 * the same snapshot, so a publish landing between two of them cannot give a file whose Navigation points at
 * a Page its pages part does not hold yet.
 */
export async function withSiteTransferSnapshotRead<T>(body: (db: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await body(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** What the Site shows as its Theme (`sites.theme`), which a Theme's publish writes. */
export async function readSiteTransferLiveThemeWithDb(db: DbQueryable, siteId: number) {
  const { rows } = await db.query<{ theme: Record<string, unknown> }>(
    `SELECT theme FROM phis.sites WHERE id = $1`,
    [siteId],
  );
  return rows[0]?.theme ?? null;
}

/**
 * Removes a Site Page scope an import created, once its placeholder Draft was discarded: only while it
 * holds no revision and nothing points at it, so a scope somebody else wrote to or links stays. Answers
 * whether it went.
 */
export async function deleteSiteTransferEmptyPageScopeWithDb(db: DbQueryable, siteId: number, scopeId: number) {
  const { rowCount } = await db.query(
    `DELETE FROM phis.site_page_scopes s
     WHERE s.id = $2
       AND s.site_id = $1
       AND s.published_revision_id IS NULL
       AND s.working_draft_revision_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM phis.site_page_revisions r WHERE r.page_scope_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM phis.site_cms_references c WHERE c.target_page_scope_id = s.id)`,
    [siteId, scopeId],
  );
  return (rowCount ?? 0) > 0;
}
