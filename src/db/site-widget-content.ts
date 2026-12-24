import "server-only";

import type { PoolClient } from "pg";

import {
  insertSiteContentVersion,
  normalizeHtmlContent,
  normalizeMarkdownContent,
  normalizeOptionalText,
  setSiteContentCurrentVersion,
  upsertSiteContentTextField,
  SITE_CONTENT_FLAG_WITHDRAWN,
  SITE_CONTENT_STATUS_DRAFT,
  SITE_CONTENT_STATUS_PUBLISHED,
  SITE_CONTENT_TYPE_ASSET,
  SITE_CONTENT_TYPE_HTML,
  SITE_CONTENT_TYPE_MARKDOWN,
  SITE_CONTENT_TYPE_TEXT,
  type DbQueryable,
} from "@/db/site-content";
import {
  collectSiteCmsContentReferences,
  PhiCmsReferenceSourceKind,
  replaceSiteCmsReferencesWithDb,
} from "@/db/site-cms-references";
import {
  readSiteContentPerson,
  siteContentPersonSql,
  toSiteContentIso,
  type SiteContentPerson,
  type SiteContentPersonColumns,
} from "@/db/site-content-people";
import { PhisMediaSpaceKind } from "@/lib/constants/media-space-kinds";
import { getPool, withTransaction } from "@/lib/db";
import {
  collectRevisionWidgetInstanceIds,
  deleteOrphanedSiteWidgetContentWithDb,
  isPresetWidgetInstance,
} from "@/db/site-widget-content-sweep.mts";
import { normalizeSiteCmsPath } from "@/lib/helpers/cms-path";

export { collectRevisionWidgetInstanceIds, deleteOrphanedSiteWidgetContentWithDb, isPresetWidgetInstance };

/*
 * The content of Widgets, bound by instance and published apart from structure (CONTENT.md).
 *
 * A Widget names the config field that is its content through `contentBinding`; the row that answers
 * for it is the one whose `instance_id` is the Widget's id. Revision trees hold neither a content id nor
 * a version pin, so a structure reset, restore or publish leaves the binding where it is.
 */

export type SiteWidgetContentStorage = "text" | "html" | "markdown" | "asset";

export type SiteWidgetContentStage = "published" | "current";

const SITE_WIDGET_CONTENT_TYPE_BY_STORAGE = {
  text: SITE_CONTENT_TYPE_TEXT,
  html: SITE_CONTENT_TYPE_HTML,
  markdown: SITE_CONTENT_TYPE_MARKDOWN,
  asset: SITE_CONTENT_TYPE_ASSET,
} as const satisfies Record<SiteWidgetContentStorage, number>;

/** The text field a storage keeps its value under; an asset keeps it in `site_content_versions.asset_id`. */
const SITE_WIDGET_CONTENT_FIELD_BY_STORAGE = {
  text: "text",
  html: "html",
  markdown: "markdown",
  asset: null,
} as const satisfies Record<SiteWidgetContentStorage, string | null>;

export const SITE_WIDGET_CONTENT_TYPES: readonly number[] = Object.values(SITE_WIDGET_CONTENT_TYPE_BY_STORAGE);

/** The storage of a Widget's content row, by its type; `null` for a content type's entry. */
export function getSiteWidgetContentStorage(type: number): SiteWidgetContentStorage | null {
  const entry = Object.entries(SITE_WIDGET_CONTENT_TYPE_BY_STORAGE).find(([, value]) => value === type);
  return entry ? entry[0] as SiteWidgetContentStorage : null;
}

export function isSiteWidgetContentStorage(value: unknown): value is SiteWidgetContentStorage {
  return typeof value === "string" && Object.hasOwn(SITE_WIDGET_CONTENT_TYPE_BY_STORAGE, value);
}

/**
 * Content that would show a file of somebody's private Space (a User Space): refused, because what a Site
 * shows must never depend on one person's account, which is deleted whole with its files. Nothing was
 * written; the writer picks a file of the Site's library instead.
 */
/** A Widget saved without the value its content binding stores. */
export class SiteWidgetContentMissingError extends Error {
  readonly code = "cms_widget_content_missing";

  constructor(
    /** The missing value, as `config.<key>`. */
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = "SiteWidgetContentMissingError";
  }
}

export class SiteContentPrivateAssetError extends Error {
  readonly assetId: number;

  constructor(assetId: number) {
    super(`Media asset ${assetId} lies outside the Site's library; content can only show files of that library.`);
    this.name = "SiteContentPrivateAssetError";
    this.assetId = assetId;
  }
}

/**
 * A write that did not build on the row's current version: somebody else saved in between. Nothing was
 * written; the writer reloads and decides.
 */
export class SiteContentConflictError extends Error {
  readonly contentId: number;
  readonly currentVersionId: number | null;

  constructor(contentId: number, currentVersionId: number | null) {
    super(`Site content ${contentId} has moved on to version ${currentVersionId ?? "none"}.`);
    this.name = "SiteContentConflictError";
    this.contentId = contentId;
    this.currentVersionId = currentVersionId;
  }
}

export type SiteWidgetContentRow = {
  id: number;
  instanceId: string;
  type: number;
  slug: string;
  currentVersionId: number | null;
  publishedVersionId: number | null;
  submittedVersionId: number | null;
  /** Taken off the live Site, which only publishing this content puts back. */
  withdrawn: boolean;
};

type SiteWidgetContentRowSql = {
  id: number;
  instance_id: string;
  type: number;
  slug: string;
  current_version_id: number | null;
  published_version_id: number | null;
  submitted_version_id: number | null;
  flags: number;
};

function mapRow(row: SiteWidgetContentRowSql): SiteWidgetContentRow {
  return {
    id: row.id,
    instanceId: row.instance_id,
    type: row.type,
    slug: row.slug,
    currentVersionId: row.current_version_id,
    publishedVersionId: row.published_version_id,
    submittedVersionId: row.submitted_version_id,
    withdrawn: (row.flags & SITE_CONTENT_FLAG_WITHDRAWN) !== 0,
  };
}

/** The content rows bound to these Widget instances, keyed by instance id. */
export async function readSiteWidgetContentRowsWithDb(
  db: DbQueryable,
  siteId: number,
  instanceIds: readonly string[],
  options?: { forUpdate?: boolean },
): Promise<Map<string, SiteWidgetContentRow>> {
  const ids = [...new Set(instanceIds.filter((id) => typeof id === "string" && id.length > 0))];
  if (ids.length === 0) return new Map();
  const { rows } = await db.query<SiteWidgetContentRowSql>(
    `SELECT id, instance_id, type, slug, current_version_id, published_version_id, submitted_version_id, flags
     FROM phis.site_content
     WHERE site_id = $1
       AND instance_id = ANY($2::varchar[])
     ORDER BY id ASC
     ${options?.forUpdate ? "FOR UPDATE" : ""}`,
    [siteId, ids],
  );
  return new Map(rows.map((row) => [row.instance_id, mapRow(row)]));
}

/**
 * What one version of a content holds for a storage: its source text, or its asset id -- `null` for a
 * version without one. `undefined` where the content has no such version.
 */
async function readSiteWidgetContentVersionValueWithDb(
  db: DbQueryable,
  contentId: number,
  versionId: number,
  storage: SiteWidgetContentStorage,
): Promise<string | number | null | undefined> {
  const field = SITE_WIDGET_CONTENT_FIELD_BY_STORAGE[storage];
  if (field == null) {
    const { rows } = await db.query<{ asset_id: number | null }>(
      `SELECT asset_id FROM phis.site_content_versions WHERE id = $1 AND content_id = $2`,
      [versionId, contentId],
    );
    return rows[0] ? rows[0].asset_id : undefined;
  }
  const { rows } = await db.query<{ msg: string }>(
    `SELECT msg.msg
     FROM phis.site_content_version_text xt
     JOIN phis.tr_site_msg msg ON msg.id = xt.msg_id
     WHERE xt.version_id = $1
       AND xt.field_name = $2`,
    [versionId, field],
  );
  return rows[0]?.msg ?? null;
}

function normalizeSiteWidgetContentValue(storage: SiteWidgetContentStorage, value: string | number | null) {
  switch (storage) {
    case "asset": {
      // `null` is "no image": a version without an asset.
      if (value === null) return null;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
        throw new Error("An asset content value must be a positive asset id or null.");
      }
      return value;
    }
    case "html":
      return normalizeHtmlContent(String(value));
    case "markdown":
      return normalizeMarkdownContent(String(value));
    case "text": {
      const text = typeof value === "string" ? value.trim() : "";
      if (!text) {
        throw new Error("A text content value must not be empty.");
      }
      return text;
    }
  }
}

/**
 * Where a Widget's content is shown, as the last write that knew it said: a Site Page by its scope, a
 * Module's Page by its preset, or an Area. It is what the Editor's lists name, and nothing reads it to
 * render -- the binding is the instance id. A preset node bound through the Editor has no revision a query
 * could find it in, so the place is written down rather than searched for. The scope and not the path is
 * kept, so a Page that moves takes its texts with it.
 */
export type SiteWidgetContentPlace =
  | { scope: "page"; area: string; pageScopeId: number | null; ownerModuleId: string | null; presetKey: string | null }
  | { scope: "area"; area: string };

/** The place as an Editor write states it: the Page it had open by its path or preset, or the Area. */
export type SiteWidgetContentPlaceInput =
  | { scope: "page"; area: string; path: string | null; ownerModuleId: string | null; presetKey: string | null }
  | { scope: "area"; area: string };

/** The stored form of a stated place; `null` for a path no Page of the Area holds. */
async function resolveSiteWidgetContentPlaceWithDb(
  db: DbQueryable,
  siteId: number,
  areaMask: number,
  place: SiteWidgetContentPlaceInput,
): Promise<SiteWidgetContentPlace | null> {
  if (place.scope === "area") return place;
  const { path, ...rest } = place;
  if (place.ownerModuleId && place.presetKey) {
    return { ...rest, pageScopeId: null };
  }
  const { rows } = await db.query<{ id: number }>(
    `SELECT id FROM phis.site_page_scopes WHERE site_id = $1 AND area_id = $2 AND path = $3`,
    [siteId, areaMask, normalizeSiteCmsPath(path ?? "")],
  );
  return rows[0] ? { ...rest, pageScopeId: rows[0].id } : null;
}

export type SiteWidgetContentWriteInput = {
  siteId: number;
  instanceId: string;
  storage: SiteWidgetContentStorage;
  /** A text, or an asset id; `null` for an `asset` content that shows no image. */
  value: string | number | null;
  /** The version the writer read; `null` for a Widget that had no content. */
  baseVersionId: number | null;
  /** The slug a new row is created under. */
  slug: string;
  /** The Area relative references in an HTML or Markdown body resolve against. */
  referenceAreaId: number;
  /** An asset version's words, copied from the media asset when the version is written. */
  asset?: { title: string | null; altText: string | null } | null;
  /** Where the Widget is shown; kept on the row for the Publisher's queue. */
  place?: SiteWidgetContentPlace | null;
  createdByUserId?: number | null;
};

export type SiteWidgetContentWriteResult = {
  contentId: number;
  /** The row's current version after the write -- the new one, or the one an unchanged write left. */
  versionId: number;
  written: boolean;
  /**
   * The version the writer's value stands on. It is `versionId`, except where nothing was written because
   * the value is still the one read and somebody else has saved since: then it is the version read.
   */
  valueVersionId: number;
  /** The value as stored: HTML sanitised, Markdown and text trimmed. */
  value: string | number | null;
};

/**
 * Writes a Widget's content as a new version and points the draft at it (CONTENT.md, Concurrent writers).
 *
 * A value equal to the current version's writes nothing, and so does one equal to the version the writer
 * read: a writer who did not change what they read is not overwriting anybody. Anything else must build on
 * the current version, or is refused with `SiteContentConflictError` before anything is written.
 */
export async function writeSiteWidgetContentWithClient(
  client: PoolClient,
  input: SiteWidgetContentWriteInput,
): Promise<SiteWidgetContentWriteResult> {
  const type = SITE_WIDGET_CONTENT_TYPE_BY_STORAGE[input.storage];
  const value = normalizeSiteWidgetContentValue(input.storage, input.value);
  if (input.storage === "asset" && value !== null) {
    // Asked in the writing transaction, so a file moved meanwhile cannot slip in under the check.
    const { rowCount } = await client.query(
      `SELECT 1 FROM phis.media_assets a
         JOIN phis.media_spaces s ON s.id = a.space_id AND s.site_id = a.site_id
        WHERE a.site_id = $1 AND a.id = $2 AND s.kind <> ${PhisMediaSpaceKind.Site}`,
      [input.siteId, value],
    );
    if ((rowCount ?? 0) > 0) {
      throw new SiteContentPrivateAssetError(value as number);
    }
  }
  const existing = (await readSiteWidgetContentRowsWithDb(client, input.siteId, [input.instanceId], {
    forUpdate: true,
  })).get(input.instanceId);

  let contentId: number;
  if (existing) {
    if (existing.type !== type) {
      throw new Error(
        `Widget ${input.instanceId} is bound to content of type ${existing.type}, not ${input.storage}.`,
      );
    }
    contentId = existing.id;
    if (input.place) {
      await client.query(
        `UPDATE phis.site_content SET meta = meta || jsonb_build_object('place', $2::jsonb) WHERE id = $1`,
        [contentId, JSON.stringify(input.place)],
      );
    }
    const currentVersionId = existing.currentVersionId;
    if (currentVersionId != null) {
      const currentValue = await readSiteWidgetContentVersionValueWithDb(client, contentId, currentVersionId, input.storage);
      if (currentValue === value) {
        return { contentId, versionId: currentVersionId, written: false, valueVersionId: currentVersionId, value };
      }
      if (input.baseVersionId != null && input.baseVersionId !== currentVersionId) {
        const baseValue = await readSiteWidgetContentVersionValueWithDb(client, contentId, input.baseVersionId, input.storage);
        if (baseValue === value) {
          return {
            contentId,
            versionId: currentVersionId,
            written: false,
            valueVersionId: input.baseVersionId,
            value,
          };
        }
      }
    }
    if (input.baseVersionId !== currentVersionId) {
      throw new SiteContentConflictError(contentId, currentVersionId);
    }
  } else {
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO phis.site_content (site_id, type, slug, status, instance_id, meta)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       RETURNING id`,
      [
        input.siteId,
        type,
        input.slug,
        SITE_CONTENT_STATUS_DRAFT,
        input.instanceId,
        JSON.stringify({
          ...(input.storage === "asset" ? {} : { format: input.storage }),
          ...(input.place ? { place: input.place } : {}),
        }),
      ],
    );
    contentId = rows[0]!.id;
  }

  const versionId = await insertSiteContentVersion(client, {
    contentId,
    assetId: input.storage === "asset" ? (value as number | null) : null,
    meta: input.storage === "asset" ? {} : { format: input.storage },
    createdByUserId: input.createdByUserId ?? null,
  });
  const field = SITE_WIDGET_CONTENT_FIELD_BY_STORAGE[input.storage];
  if (field != null) {
    await upsertSiteContentTextField(client, {
      siteId: input.siteId,
      ctx: "",
      versionId,
      fieldName: field,
      value: value as string,
    });
    if (input.storage === "html" || input.storage === "markdown") {
      await replaceSiteCmsReferencesWithDb(client, {
        siteId: input.siteId,
        sourceKind: PhiCmsReferenceSourceKind.Content,
        sourceScopeId: contentId,
        sourceRevisionId: versionId,
        references: collectSiteCmsContentReferences(input.storage, value as string, {
          targetAreaId: input.referenceAreaId,
        }),
      });
    }
  } else {
    for (const [fieldName, text] of [
      ["title", normalizeOptionalText(input.asset?.title)],
      ["alt", normalizeOptionalText(input.asset?.altText)],
    ] as const) {
      if (text) {
        await upsertSiteContentTextField(client, { siteId: input.siteId, ctx: "", versionId, fieldName, value: text });
      }
    }
  }
  await setSiteContentCurrentVersion(client, { contentId, versionId });

  return { contentId, versionId, written: true, valueVersionId: versionId, value };
}

/**
 * The version each bound Widget shows in a stage: the published one for the live Site, the current one for
 * everything that edits or previews. A row without a version in the stage is still reported, so a caller
 * can tell "bound, nothing published" from "not bound".
 */
export async function readSiteWidgetContentVersionsWithDb(
  db: DbQueryable,
  siteId: number,
  instanceIds: readonly string[],
  stage: SiteWidgetContentStage,
): Promise<Map<string, { row: SiteWidgetContentRow; versionId: number | null }>> {
  const rows = await readSiteWidgetContentRowsWithDb(db, siteId, instanceIds);
  return new Map([...rows].map(([instanceId, row]) => [
    instanceId,
    { row, versionId: stage === "published" ? row.publishedVersionId : row.currentVersionId },
  ]));
}

/** Who wrote each of these versions, and when: what the Editor shows and asks about before publishing. */
export async function readSiteWidgetContentWriters(versionIds: readonly number[]) {
  if (versionIds.length === 0) {
    return new Map<number, { currentWrittenAt: string; currentWrittenBy: SiteContentPerson | null }>();
  }
  const writer = siteContentPersonSql("v.created_by_user_id");
  const { rows } = await getPool().query<SiteContentPersonColumns & { id: number; created_at: Date }>(
    `SELECT v.id, v.created_at, ${writer.columns}
     FROM phis.site_content_versions v
     ${writer.joins}
     WHERE v.id = ANY($1::int[])`,
    [versionIds],
  );
  return new Map(rows.map((row) => [row.id, {
    currentWrittenAt: toSiteContentIso(row.created_at),
    currentWrittenBy: readSiteContentPerson(row),
  }]));
}

export type SiteWidgetContentItem = { contentId: number; versionId: number };

export type SiteWidgetContentItemsOutcome =
  | { ok: true; items: SiteWidgetContentItem[] }
  /** The first item that refused the act; nothing was written for any of them. */
  | { ok: false; reason: "missing" | "version_mismatch"; contentId: number };

/**
 * Holds the rows of the named contents, by ascending id (the order every writer of several content rows
 * locks in: a structure save and a structure publish do the same, so none of them can deadlock another), and checks each item before anything is written:
 * `current` asks that the version is the row's current one, `own` that it is one of the row's.
 */
async function actOnSiteWidgetContents(
  input: { siteId: number; items: readonly SiteWidgetContentItem[] },
  accepts: "own" | "current",
  write: (client: PoolClient, contentIds: number[], versionIds: number[]) => Promise<void>,
): Promise<SiteWidgetContentItemsOutcome> {
  return withTransaction(async (client) => {
    const contentIds = input.items.map((item) => item.contentId);
    const versionIds = input.items.map((item) => item.versionId);
    const { rows } = await client.query<{ id: number; current_version_id: number | null }>(
      `SELECT id, current_version_id
       FROM phis.site_content
       WHERE site_id = $1
         AND id = ANY($2::int[])
         AND type = ANY($3::smallint[])
       ORDER BY id ASC
       FOR UPDATE`,
      [input.siteId, contentIds, SITE_WIDGET_CONTENT_TYPES],
    );
    const rowsById = new Map(rows.map((row) => [row.id, row]));
    const { rows: versions } = await client.query<{ id: number; content_id: number }>(
      `SELECT id, content_id FROM phis.site_content_versions WHERE id = ANY($1::int[])`,
      [versionIds],
    );
    const contentOfVersion = new Map(versions.map((row) => [row.id, row.content_id]));
    for (const item of input.items) {
      const row = rowsById.get(item.contentId);
      if (!row) return { ok: false, reason: "missing", contentId: item.contentId };
      const fits = accepts === "current"
        ? row.current_version_id === item.versionId
        : contentOfVersion.get(item.versionId) === item.contentId;
      if (!fits) return { ok: false, reason: "version_mismatch", contentId: item.contentId };
    }
    await write(client, contentIds, versionIds);
    return { ok: true, items: input.items.map(({ contentId, versionId }) => ({ contentId, versionId })) };
  });
}

/**
 * Puts named versions of Widgets' content live and clears their submissions (CONTENT.md, Submission), all
 * or none.
 *
 * The Publisher names the versions they looked at -- normally the submitted ones -- rather than "whatever
 * is current", so an Author saving while the Publisher reads cannot slip an unread version live.
 */
export async function publishSiteWidgetContents(input: {
  siteId: number;
  items: readonly SiteWidgetContentItem[];
}): Promise<SiteWidgetContentItemsOutcome> {
  return actOnSiteWidgetContents(input, "own", async (client, contentIds, versionIds) => {
    await client.query(
      `UPDATE phis.site_content c
       SET published_version_id = x.version_id,
           status = $3,
           published_at = NOW(),
           submitted_version_id = NULL,
           flags = c.flags & ~$4::int,
           updated_at = NOW()
       FROM unnest($1::int[], $2::int[]) AS x(content_id, version_id)
       WHERE c.id = x.content_id`,
      [contentIds, versionIds, SITE_CONTENT_STATUS_PUBLISHED, SITE_CONTENT_FLAG_WITHDRAWN],
    );
  });
}

/**
 * Takes a Widget's content off the live Site; its versions stay, and so does any submission. One that was
 * live is marked, so that a Page publish does not take it for a text that was never published.
 */
export async function withdrawSiteWidgetContent(input: {
  siteId: number;
  contentId: number;
}): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE phis.site_content
     SET published_version_id = NULL,
         flags = CASE WHEN published_version_id IS NULL THEN flags ELSE flags | $5::int END,
         status = $3,
         published_at = NULL,
         updated_at = NOW()
     WHERE site_id = $1
       AND id = $2
       AND type = ANY($4::smallint[])`,
    [
      input.siteId,
      input.contentId,
      SITE_CONTENT_STATUS_DRAFT,
      SITE_WIDGET_CONTENT_TYPES,
      SITE_CONTENT_FLAG_WITHDRAWN,
    ],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Marks imported texts the source had withdrawn (CLI.md, Site export and import). With `takeOffLive`, an
 * import that publishes, one the target shows goes off its live Site as the source's did; without it, an
 * import into Drafts, what is live stays live and unmarked.
 */
export async function markSiteWidgetContentsWithdrawn(input: {
  siteId: number;
  instanceIds: readonly string[];
  takeOffLive: boolean;
}) {
  if (input.instanceIds.length === 0) return;
  await getPool().query(
    `UPDATE phis.site_content
     SET flags = flags | $3::int,
         published_version_id = NULL,
         status = $4,
         published_at = NULL,
         updated_at = NOW()
     WHERE site_id = $1
       AND instance_id = ANY($2::varchar[])
       AND type = ANY($5::smallint[])
       AND ($6::boolean OR published_version_id IS NULL)`,
    [
      input.siteId,
      input.instanceIds,
      SITE_CONTENT_FLAG_WITHDRAWN,
      SITE_CONTENT_STATUS_DRAFT,
      SITE_WIDGET_CONTENT_TYPES,
      input.takeOffLive,
    ],
  );
}

/**
 * Takes the published and the submitted version off a content that no tree shows, so that neither a Page
 * publish nor a release can bring them back. No withdrawal mark: the current version goes live with the
 * next publish of a tree that binds it, as a new text does, and cannot be withheld from it.
 */
export async function retireSiteWidgetContentVersionsWithDb(db: DbQueryable, contentId: number) {
  await db.query(
    `UPDATE phis.site_content
     SET published_version_id = NULL,
         submitted_version_id = NULL,
         status = $2,
         published_at = NULL,
         updated_at = NOW()
     WHERE id = $1
       AND (published_version_id IS NOT NULL OR submitted_version_id IS NOT NULL)`,
    [contentId, SITE_CONTENT_STATUS_DRAFT],
  );
}

/**
 * Puts current versions forward for publication, all or none. The writer names each, as with every write,
 * so a submission never covers a version its submitter has not seen.
 */
export async function submitSiteWidgetContents(input: {
  siteId: number;
  items: readonly SiteWidgetContentItem[];
}): Promise<SiteWidgetContentItemsOutcome> {
  return actOnSiteWidgetContents(input, "current", async (client, contentIds, versionIds) => {
    await client.query(
      `UPDATE phis.site_content c
       SET submitted_version_id = x.version_id,
           updated_at = NOW()
       FROM unnest($1::int[], $2::int[]) AS x(content_id, version_id)
       WHERE c.id = x.content_id`,
      [contentIds, versionIds],
    );
  });
}

/** Withdraws a submission without publishing; idempotent. */
export async function withdrawSiteWidgetContentSubmission(input: {
  siteId: number;
  contentId: number;
}): Promise<boolean> {
  const { rowCount } = await getPool().query(
    `UPDATE phis.site_content
     SET submitted_version_id = NULL,
         updated_at = NOW()
     WHERE site_id = $1
       AND id = $2
       AND type = ANY($3::smallint[])`,
    [input.siteId, input.contentId, SITE_WIDGET_CONTENT_TYPES],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Writes the contents an import brings without a tree (CLI.md, Site export and import), all or none: each on
 * its Widget's instance id, as a new draft version where the value differs from the current one.
 */
export async function writeImportedSiteWidgetContents(input: {
  siteId: number;
  createdByUserId: number | null;
  items: ReadonlyArray<{
    instanceId: string;
    storage: SiteWidgetContentStorage;
    value: string | number | null;
    referenceAreaId: number;
    place: SiteWidgetContentPlace;
  }>;
}) {
  if (input.items.length === 0) return;
  await withTransaction(async (client) => {
    // All at once and by ascending id, the order every writer of several content rows locks in.
    const rows = await readSiteWidgetContentRowsWithDb(client, input.siteId, input.items.map((item) => item.instanceId), {
      forUpdate: true,
    });
    const assetIds = input.items.flatMap((item) => item.storage === "asset" && item.value !== null ? [item.value] : []);
    const assets = new Map(assetIds.length === 0 ? [] : (await client.query<{
      id: number;
      title: string | null;
      alt_text: string | null;
    }>(
      `SELECT id, title, alt_text FROM phis.media_assets WHERE site_id = $1 AND id = ANY($2::int[])`,
      [input.siteId, assetIds],
    )).rows.map((row) => [row.id, { title: row.title, altText: row.alt_text }]));
    for (const item of input.items) {
      await writeSiteWidgetContentWithClient(client, {
        siteId: input.siteId,
        ...item,
        baseVersionId: rows.get(item.instanceId)?.currentVersionId ?? null,
        slug: `cms-widget-${item.instanceId}`,
        asset: item.storage === "asset" && typeof item.value === "number" ? assets.get(item.value) ?? null : null,
        createdByUserId: input.createdByUserId,
      });
    }
  });
}

/** A content write through the editor: one Widget, its own transaction. */
export async function saveSiteWidgetContent(
  input: Omit<SiteWidgetContentWriteInput, "place"> & { place?: SiteWidgetContentPlaceInput | null },
) {
  return withTransaction(async (client) => {
    const place = input.place
      ? await resolveSiteWidgetContentPlaceWithDb(client, input.siteId, input.referenceAreaId, input.place)
      : null;
    // The content route answers this as it is; `valueVersionId` is the structure save's alone.
    const { valueVersionId: _valueVersionId, ...result } =
      await writeSiteWidgetContentWithClient(client, { ...input, place });
    return result;
  });
}
