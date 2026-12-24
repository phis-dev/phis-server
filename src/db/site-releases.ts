import "server-only";

import { getPool } from "@/lib/db";
import {
  clipSiteContentPreview,
  readSiteContentPerson,
  SITE_CONTENT_PREVIEW_SQL,
  siteContentPersonSql,
  toSiteContentIso,
  type SiteContentPerson,
  type SiteContentPersonColumns,
} from "@/db/site-content-people";
import { readSiteTreeBoundInstanceIds } from "@/db/site-tree-texts";
import { SITE_CONTENT_FLAG_WITHDRAWN } from "@/db/site-content";
import { resolvePhisCmsAreaKey } from "@/lib/constants/cms-areas";
import { hasPhiFlag } from "@/lib/helpers/flags";
import { PhiCmsRevisionFlags } from "@phis/contracts/cms";
import { SITE_CONTENT_ENTRY_KINDS, type SiteContentEntryKind } from "@/db/site-content-entries";
import {
  isPresetWidgetInstance,
  SITE_WIDGET_CONTENT_TYPES,
} from "@/db/site-widget-content";
import { readSiteWidgetContentPlaces, type SiteWidgetContentPlaceView } from "@/db/site-content-places";

/*
 * The Publisher's queue (CONTENT.md, Submission): everything somebody put forward.
 *
 * A Page, an Area's structure or Module selection, a Navigation and a Theme wait once they were submitted;
 * a Working Draft nobody submitted does not. The texts of a submitted Page or Area shell are listed inside
 * its entry. A Widget's content submitted on its own, and a content type's entry, wait as rows of their own.
 */

export type SiteReleasePerson = SiteContentPerson;

type SiteReleaseStorage = "text" | "html" | "markdown" | "asset";

/** One text a release of its Page or Area would put live. */
export type SiteReleaseText = {
  contentId: number;
  instanceId: string;
  storage: SiteReleaseStorage;
  /** What the release publishes and names: the submitted version, or the current one of a new text. */
  versionId: number;
  currentVersionId: number | null;
  publishedVersionId: number | null;
  /** False for a text that was never published and goes live with the Page without a submission. */
  submitted: boolean;
  preview: string | null;
  writtenAt: string;
  writtenBy: SiteReleasePerson | null;
};

type SiteReleaseSubmitted = {
  revisionId: number;
  submittedAt: string;
  submittedBy: SiteReleasePerson | null;
  /** The writer kept saving after the submission: a later Working Draft is open. */
  draftAhead: boolean;
};

export type SiteReleaseItem =
  | {
      kind: "content";
      contentId: number;
      instanceId: string;
      storage: SiteReleaseStorage;
      submittedVersionId: number;
      currentVersionId: number | null;
      publishedVersionId: number | null;
      /** The submitted words, cut to a line; an asset answers its id. */
      preview: string | null;
      place: SiteWidgetContentPlaceView | null;
      writtenAt: string;
      writtenBy: SiteReleasePerson | null;
    }
  | {
      kind: "entry";
      entryKind: SiteContentEntryKind;
      contentId: number;
      slug: string;
      title: string | null;
      submittedVersionId: number;
      currentVersionId: number | null;
      publishedVersionId: number | null;
      writtenAt: string;
      writtenBy: SiteReleasePerson | null;
    }
  | (SiteReleaseSubmitted & {
      kind: "page";
      area: string;
      /** The address the Page is published by; `pendingPath` moves it with the release. */
      path: string | null;
      pendingPath: string | null;
      ownerModuleId: string | null;
      presetKey: string | null;
      change: "new" | "update" | "delete" | "address";
      texts: SiteReleaseText[];
      /** Widgets that would show nothing after the release: no words at all, or an image cleared. */
      emptyTexts: number;
    })
  | (SiteReleaseSubmitted & {
      kind: "area";
      area: string;
      /** Which of the Area's two halves: its structure, or its Module selection. */
      part: "structure" | "modules";
      /** The Shell preset the structure stands on, which its release names. Null for a Module selection. */
      ownerModuleId: string | null;
      presetKey: string | null;
      texts: SiteReleaseText[];
      emptyTexts: number;
    })
  | (SiteReleaseSubmitted & {
      kind: "navigation";
      area: string;
      /** `area:key`, as the publish and submit routes take it. */
      key: string;
      label: string | null;
    })
  | (SiteReleaseSubmitted & {
      kind: "theme";
      key: string;
      label: string | null;
    });

const STORAGE_BY_TYPE = new Map<number, SiteReleaseStorage>([
  [4, "asset"],
  [5, "text"],
  [6, "html"],
  [7, "markdown"],
]);

const ENTRY_KIND_BY_TYPE = new Map<number, SiteContentEntryKind>(
  (Object.entries(SITE_CONTENT_ENTRY_KINDS) as [SiteContentEntryKind, { type: number }][])
    .map(([kind, declaration]) => [declaration.type, kind]),
);

/** The most a queue answers of one kind; a Site with more waiting than this has a different problem. */
const SITE_RELEASES_LIMIT = 200;

type SubmittedRow = SiteContentPersonColumns & {
  revision_id: number;
  draft_revision_id: number | null;
  submitted_at: string;
};

function submittedSql() {
  const person = siteContentPersonSql("(r.meta_json #>> '{submitted,byUserId}')::int");
  return {
    columns: `r.id AS revision_id, r.meta_json #>> '{submitted,at}' AS submitted_at, ${person.columns}`,
    joins: person.joins,
  };
}

function readSubmitted(row: SubmittedRow): SiteReleaseSubmitted {
  return {
    revisionId: row.revision_id,
    submittedAt: toSiteContentIso(row.submitted_at),
    submittedBy: readSiteContentPerson(row),
    draftAhead: row.draft_revision_id != null && row.draft_revision_id !== row.revision_id,
  };
}

type ContentRow = SiteContentPersonColumns & {
  id: number;
  type: number;
  slug: string;
  instance_id: string | null;
  meta: unknown;
  submitted_version_id: number | null;
  current_version_id: number | null;
  published_version_id: number | null;
  flags: number;
  version_id: number | null;
  asset_id: number | null;
  written_at: Date | null;
  preview: string | null;
  /** The image of the published version; null for none, and where nothing is published. */
  published_asset_id: number | null;
};

/** Content rows with the version a release would publish: the submitted one, else the current one. */
function contentSql(where: string, tail = "") {
  const writer = siteContentPersonSql("v.created_by_user_id");
  return `SELECT c.id, c.type, c.slug, c.instance_id, c.meta,
                 c.submitted_version_id, c.current_version_id, c.published_version_id, c.flags,
                 v.id AS version_id, v.asset_id, v.created_at AS written_at,
                 ${writer.columns},
                 ${SITE_CONTENT_PREVIEW_SQL} AS preview,
                 (SELECT p.asset_id FROM phis.site_content_versions p
                   WHERE p.id = c.published_version_id) AS published_asset_id
          FROM phis.site_content c
          LEFT JOIN phis.site_content_versions v
            ON v.id = COALESCE(c.submitted_version_id, c.current_version_id)
          ${writer.joins}
          WHERE c.site_id = $1 AND ${where}
          ${tail}`;
}

function contentPreview(row: ContentRow) {
  return row.asset_id != null ? String(row.asset_id) : clipSiteContentPreview(row.preview);
}

/** The texts a release of one tree would publish, and how many of its Widgets would show nothing after it. */
function treeTexts(tree: unknown, deleted: boolean, rows: ReadonlyMap<string, ContentRow>) {
  const texts: SiteReleaseText[] = [];
  let emptyTexts = 0;
  for (const instanceId of deleted ? [] : readSiteTreeBoundInstanceIds(tree)) {
    const row = rows.get(instanceId);
    if (!row || row.current_version_id == null) {
      // A preset node without a row shows the preset's value.
      if (!isPresetWidgetInstance(instanceId)) emptyTexts += 1;
      continue;
    }
    // A release leaves a withdrawn text offline; a submission on it waits in a row of its own.
    if (hasPhiFlag(row.flags, SITE_CONTENT_FLAG_WITHDRAWN)) continue;
    const storage = STORAGE_BY_TYPE.get(row.type);
    const submitted = row.submitted_version_id != null;
    // An image cleared: what would be live after the release is a version without an asset.
    if (storage === "asset" && row.version_id != null) {
      const liveAsset = submitted || row.published_version_id == null ? row.asset_id : row.published_asset_id;
      if (liveAsset == null) emptyTexts += 1;
    }
    if (!storage || row.version_id == null || (!submitted && row.published_version_id != null)) continue;
    texts.push({
      contentId: row.id,
      instanceId,
      storage,
      versionId: row.version_id,
      currentVersionId: row.current_version_id,
      publishedVersionId: row.published_version_id,
      submitted,
      preview: contentPreview(row),
      writtenAt: toSiteContentIso(row.written_at!),
      writtenBy: readSiteContentPerson(row),
    });
  }
  return { texts, emptyTexts };
}

/** Everything of this Site that waits for a Publisher, newest first within each kind. */
export async function listSiteReleases(siteId: number): Promise<SiteReleaseItem[]> {
  const pool = getPool();
  const submitted = submittedSql();

  const [pages, areas, navigations, themes] = await Promise.all([
    pool.query<SubmittedRow & {
      area_id: number;
      path: string | null;
      draft_path: string | null;
      owner_module_id: string | null;
      preset_key: string | null;
      published_revision_id: number | null;
      flags: number;
      tree_json: unknown;
    }>(
      `SELECT s.area_id, s.path, s.draft_path, s.owner_module_id, s.preset_key, s.published_revision_id,
              s.working_draft_revision_id AS draft_revision_id, r.flags, r.tree_json, ${submitted.columns}
       FROM phis.site_page_scopes s
       JOIN phis.site_page_revisions r ON r.id = s.submitted_revision_id
       ${submitted.joins}
       WHERE s.site_id = $1
       ORDER BY r.meta_json #>> '{submitted,at}' DESC, r.id DESC
       LIMIT $2`,
      [siteId, SITE_RELEASES_LIMIT],
    ),
    pool.query<SubmittedRow & {
      area_id: number;
      part: "structure" | "modules";
      owner_module_id: string | null;
      preset_key: string | null;
      tree_json: unknown;
    }>(
      `SELECT s.area_id, part.part, part.draft_revision_id,
              r.tree_json #>> '{sourcePreset,ownerModuleId}' AS owner_module_id,
              r.tree_json #>> '{sourcePreset,presetKey}' AS preset_key,
              CASE WHEN part.part = 'structure' THEN r.tree_json END AS tree_json,
              ${submitted.columns}
       FROM phis.site_area_scopes s
       CROSS JOIN LATERAL (
         VALUES ('structure', s.submitted_revision_id, s.working_draft_revision_id),
                ('modules', s.submitted_module_revision_id, s.working_module_draft_revision_id)
       ) AS part(part, revision_id, draft_revision_id)
       JOIN phis.site_area_revisions r ON r.id = part.revision_id
       ${submitted.joins}
       WHERE s.site_id = $1
       ORDER BY r.meta_json #>> '{submitted,at}' DESC, r.id DESC`,
      [siteId],
    ),
    pool.query<SubmittedRow & { key: string; label: string | null }>(
      `SELECT s.key, s.label, s.working_draft_revision_id AS draft_revision_id, ${submitted.columns}
       FROM phis.site_nav_scopes s
       JOIN phis.site_nav_revisions r ON r.id = s.submitted_revision_id
       ${submitted.joins}
       WHERE s.site_id = $1
       ORDER BY r.meta_json #>> '{submitted,at}' DESC, r.id DESC
       LIMIT $2`,
      [siteId, SITE_RELEASES_LIMIT],
    ),
    pool.query<SubmittedRow & { key: string; label: string | null }>(
      `SELECT s.key, s.label, s.working_draft_revision_id AS draft_revision_id, ${submitted.columns}
       FROM phis.site_theme_scopes s
       JOIN phis.site_theme_revisions r ON r.id = s.submitted_revision_id
       ${submitted.joins}
       WHERE s.site_id = $1
       ORDER BY r.meta_json #>> '{submitted,at}' DESC, r.id DESC
       LIMIT $2`,
      [siteId, SITE_RELEASES_LIMIT],
    ),
  ]);

  // A deletion lists no texts, so what was submitted on such a Page stays in rows of its own.
  const treeIds = [...new Set([
    ...pages.rows.filter((row) => !hasPhiFlag(row.flags, PhiCmsRevisionFlags.Deleted)),
    ...areas.rows,
  ].flatMap((row) => readSiteTreeBoundInstanceIds(row.tree_json)))];
  const [inTrees, standalone] = await Promise.all([
    treeIds.length === 0
      ? { rows: [] as ContentRow[] }
      : pool.query<ContentRow>(contentSql(`c.instance_id = ANY($2::varchar[])`), [siteId, treeIds]),
    pool.query<ContentRow>(
      contentSql(
        `c.submitted_version_id IS NOT NULL
           AND (c.instance_id IS NULL OR c.instance_id <> ALL($2::varchar[]) OR (c.flags & $4::int) <> 0)`,
        `ORDER BY v.created_at DESC, c.id DESC LIMIT $3`,
      ),
      [siteId, treeIds, SITE_RELEASES_LIMIT, SITE_CONTENT_FLAG_WITHDRAWN],
    ),
  ]);
  const textRows = new Map(inTrees.rows.map((row) => [row.instance_id!, row]));
  const places = await readSiteWidgetContentPlaces(siteId, standalone.rows.map((row) => row.meta));

  const items: SiteReleaseItem[] = [];
  standalone.rows.forEach((row, index) => {
    const storage = SITE_WIDGET_CONTENT_TYPES.includes(row.type) ? STORAGE_BY_TYPE.get(row.type) : undefined;
    if (storage && row.instance_id) {
      items.push({
        kind: "content",
        contentId: row.id,
        instanceId: row.instance_id,
        storage,
        submittedVersionId: row.submitted_version_id!,
        currentVersionId: row.current_version_id,
        publishedVersionId: row.published_version_id,
        preview: contentPreview(row),
        place: places[index]!,
        writtenAt: toSiteContentIso(row.written_at!),
        writtenBy: readSiteContentPerson(row),
      });
      return;
    }
    const entryKind = ENTRY_KIND_BY_TYPE.get(row.type);
    if (entryKind) {
      items.push({
        kind: "entry",
        entryKind,
        contentId: row.id,
        slug: row.slug,
        title: clipSiteContentPreview(row.preview),
        submittedVersionId: row.submitted_version_id!,
        currentVersionId: row.current_version_id,
        publishedVersionId: row.published_version_id,
        writtenAt: toSiteContentIso(row.written_at!),
        writtenBy: readSiteContentPerson(row),
      });
    }
  });
  for (const row of pages.rows) {
    const deleted = hasPhiFlag(row.flags, PhiCmsRevisionFlags.Deleted);
    const change = deleted
      ? "delete"
      : row.published_revision_id == null
        ? "new"
        : row.draft_path != null && row.published_revision_id === row.revision_id
          ? "address"
          : "update";
    items.push({
      kind: "page",
      area: resolvePhisCmsAreaKey(row.area_id),
      path: row.path,
      pendingPath: row.draft_path,
      ownerModuleId: row.owner_module_id,
      presetKey: row.preset_key,
      change,
      ...readSubmitted(row),
      ...treeTexts(row.tree_json, deleted, textRows),
    });
  }
  for (const row of areas.rows) {
    items.push({
      kind: "area",
      area: resolvePhisCmsAreaKey(row.area_id),
      part: row.part,
      ownerModuleId: row.owner_module_id,
      presetKey: row.preset_key,
      ...readSubmitted(row),
      ...treeTexts(row.tree_json, false, textRows),
    });
  }
  for (const row of navigations.rows) {
    items.push({
      kind: "navigation",
      area: row.key.slice(0, row.key.indexOf(":")),
      key: row.key,
      label: row.label,
      ...readSubmitted(row),
    });
  }
  for (const row of themes.rows) {
    items.push({ kind: "theme", key: row.key, label: row.label, ...readSubmitted(row) });
  }
  return items;
}
