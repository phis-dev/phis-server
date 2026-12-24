import "server-only";

import type { PoolClient } from "pg";

import {
  clipSiteContentPreview,
  readSiteContentPerson,
  SITE_CONTENT_PREVIEW_SQL,
  siteContentPersonSql,
  toSiteContentIso,
  type SiteContentPerson,
  type SiteContentPersonColumns,
} from "@/db/site-content-people";
import { SITE_CONTENT_FLAG_WITHDRAWN, SITE_CONTENT_STATUS_PUBLISHED } from "@/db/site-content";
import { getSiteWidgetContentStorage, type SiteWidgetContentStorage } from "@/db/site-widget-content";
import { isPhiRecord } from "@/lib/helpers/record";

/*
 * The texts of a Page or an Area shell: the content rows bound to the Widgets of one revision tree
 * (CONTENT.md, Publishing with texts). Publishing, submitting and withdrawing a Page act on them in the
 * transaction that moves the structure, with the rows locked in ascending id order after the scope row.
 */

type DbQueryable = Pick<PoolClient, "query">;

/** What a structure publish does with the texts of the tree it puts live. */
export type SitePublishTexts =
  /** Structure alone: a Site import and an Area revert decide about content themselves. */
  | { mode: "none" }
  /** Every text whose current version is not the published one, as the Builder publishes. */
  | {
      mode: "current";
      actorUserId: number | null;
      /** Versions written by others that the actor has seen and publishes. */
      confirmedVersionIds: readonly number[];
      /** Texts written by others that stay drafts; their published version stays live. */
      withheldContentIds: readonly number[];
    }
  /** What was put forward, named version by version, as the Releases list showed it. */
  | { mode: "submitted"; confirmedVersionIds: readonly number[] };

export type SitePublishedText = { contentId: number; instanceId: string; versionId: number };

export type SiteTextByOthers = SitePublishedText & {
  /** What the content holds, so that an image is not shown by its number. */
  storage: SiteWidgetContentStorage;
  preview: string | null;
  writtenBy: SiteContentPerson | null;
  writtenAt: string;
};

/** The publish would put live what others wrote, and the actor has not said so. Nothing was written. */
export class SiteTextsByOthersError extends Error {
  readonly code = "texts_by_others";

  constructor(readonly texts: SiteTextByOthers[]) {
    super(`${texts.length === 1 ? "1 text was" : `${texts.length} texts were`} last changed by others.`);
    this.name = "SiteTextsByOthersError";
  }
}

/** A text named as withheld that goes live with the Page in any case. Nothing was written. */
export class SiteTextWithheldError extends Error {
  readonly code = "withheld_text_not_allowed";

  constructor(readonly contentId: number) {
    super(`Text ${contentId} cannot be withheld: only a published text that somebody else changed can.`);
    this.name = "SiteTextWithheldError";
  }
}

/** A release or withdrawal that does not match what is put forward now. Nothing was written. */
export class SiteSubmissionChangedError extends Error {
  readonly code = "submission_changed";

  constructor() {
    super("The submission changed since it was listed. Reload the list.");
    this.name = "SiteSubmissionChangedError";
  }
}

/** The instance ids of a revision tree's content-bound Widgets, in tree order. */
export function readSiteTreeBoundInstanceIds(tree: unknown): string[] {
  if (!isPhiRecord(tree) || !Array.isArray(tree.contentWidgets)) return [];
  return tree.contentWidgets.flatMap((widget) =>
    isPhiRecord(widget) && widget.contentBinding && typeof widget.id === "string" && widget.id ? [widget.id] : []);
}

type TreeTextRow = {
  id: number;
  instance_id: string;
  current_version_id: number | null;
  published_version_id: number | null;
  submitted_version_id: number | null;
  writer_user_id: number | null;
  flags: number;
};

async function lockSiteTreeTextsWithDb(
  db: DbQueryable,
  siteId: number,
  instanceIds: readonly string[],
): Promise<TreeTextRow[]> {
  if (instanceIds.length === 0) return [];
  const { rows } = await db.query<TreeTextRow>(
    `SELECT c.id, c.instance_id, c.current_version_id, c.published_version_id, c.submitted_version_id, c.flags,
            v.created_by_user_id AS writer_user_id
     FROM phis.site_content c
     LEFT JOIN phis.site_content_versions v ON v.id = c.current_version_id
     WHERE c.site_id = $1
       AND c.instance_id = ANY($2::varchar[])
     ORDER BY c.id ASC
     FOR UPDATE OF c`,
    [siteId, [...new Set(instanceIds)]],
  );
  return rows;
}

/** Clears submissions, where one stands. */
async function clearSiteTextSubmissionsWithDb(db: DbQueryable, contentIds: readonly number[]) {
  if (contentIds.length === 0) return;
  await db.query(
    `UPDATE phis.site_content
     SET submitted_version_id = NULL,
         updated_at = NOW()
     WHERE id = ANY($1::int[])
       AND submitted_version_id IS NOT NULL`,
    [contentIds],
  );
}

async function readSiteTextsByOthersWithDb(
  db: DbQueryable,
  texts: readonly SitePublishedText[],
): Promise<SiteTextByOthers[]> {
  const writer = siteContentPersonSql("v.created_by_user_id");
  const { rows } = await db.query<SiteContentPersonColumns & {
    id: number;
    created_at: Date;
    asset_id: number | null;
    preview: string | null;
    type: number;
  }>(
    `SELECT v.id, v.created_at, v.asset_id, c.type, ${SITE_CONTENT_PREVIEW_SQL} AS preview, ${writer.columns}
     FROM phis.site_content_versions v
     JOIN phis.site_content c ON c.id = v.content_id
     ${writer.joins}
     WHERE v.id = ANY($1::int[])`,
    [texts.map((text) => text.versionId)],
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return texts.map((text) => {
    const row = byId.get(text.versionId)!;
    return {
      ...text,
      storage: getSiteWidgetContentStorage(row.type)!,
      preview: row.asset_id == null ? clipSiteContentPreview(row.preview) : String(row.asset_id),
      writtenBy: readSiteContentPerson(row),
      writtenAt: toSiteContentIso(row.created_at),
    };
  });
}

export type SiteTreeTextsPlan = {
  publish: SitePublishedText[];
  /** Texts of the tree taken off the live Site, which stay off it; each with its current version. */
  withdrawn: SitePublishedText[];
  clearSubmissionOf: number[];
};

/**
 * Locks the texts a publish concerns and decides what happens to each. Every refusal happens here, before
 * anything is written.
 *
 * `tree` is the revision going live, `previousTree` the published one and `supersededTree` a submitted
 * revision this publish passes over. A deletion publishes no texts. A submission on a text that only those
 * two showed is cleared, since nobody can see what it would release.
 */
export async function planSiteTreeTextsPublishWithDb(
  db: DbQueryable,
  siteId: number,
  input: {
    tree: unknown;
    previousTree: unknown;
    supersededTree: unknown;
    deleted: boolean;
    texts: SitePublishTexts;
  },
): Promise<SiteTreeTextsPlan> {
  const texts = input.texts;
  if (texts.mode === "none") {
    return { publish: [], withdrawn: [], clearSubmissionOf: [] };
  }
  const shown = new Set(input.deleted ? [] : readSiteTreeBoundInstanceIds(input.tree));
  const removed = [
    ...readSiteTreeBoundInstanceIds(input.previousTree),
    ...readSiteTreeBoundInstanceIds(input.supersededTree),
    ...(input.deleted ? readSiteTreeBoundInstanceIds(input.tree) : []),
  ].filter((id) => !shown.has(id));
  const rows = await lockSiteTreeTextsWithDb(db, siteId, [...shown, ...removed]);
  const plan: SiteTreeTextsPlan = {
    publish: [],
    withdrawn: [],
    clearSubmissionOf: rows.filter((row) => !shown.has(row.instance_id)).map((row) => row.id),
  };
  // A withdrawn text goes live by being published itself and by nothing else: it is named and left as it
  // is, a submission on it included.
  const kept: TreeTextRow[] = [];
  for (const row of rows) {
    if (!shown.has(row.instance_id)) continue;
    if ((row.flags & SITE_CONTENT_FLAG_WITHDRAWN) === 0) {
      kept.push(row);
    } else if (row.current_version_id != null) {
      plan.withdrawn.push({ contentId: row.id, instanceId: row.instance_id, versionId: row.current_version_id });
    }
  }

  if (texts.mode === "submitted") {
    for (const row of kept) {
      // A text never published is not left empty: without a submission its current version goes live.
      const versionId = row.submitted_version_id ??
        (row.published_version_id == null ? row.current_version_id : null);
      if (versionId != null) {
        plan.publish.push({ contentId: row.id, instanceId: row.instance_id, versionId });
      }
    }
    const confirmed = new Set(texts.confirmedVersionIds);
    if (confirmed.size !== plan.publish.length || !plan.publish.every((text) => confirmed.has(text.versionId))) {
      throw new SiteSubmissionChangedError();
    }
    return plan;
  }

  const confirmed = new Set(texts.confirmedVersionIds);
  const withheld = new Set(texts.withheldContentIds);
  const unconfirmed: SitePublishedText[] = [];
  for (const row of kept) {
    const versionId = row.current_version_id;
    if (versionId == null || versionId === row.published_version_id) {
      plan.clearSubmissionOf.push(row.id);
      continue;
    }
    // A version without a writer (import, deleted account) counts as somebody else's.
    const changedByOthers = row.published_version_id != null &&
      (row.writer_user_id == null || row.writer_user_id !== texts.actorUserId);
    if (withheld.has(row.id)) {
      if (!changedByOthers) throw new SiteTextWithheldError(row.id);
      continue;
    }
    const text = { contentId: row.id, instanceId: row.instance_id, versionId };
    if (changedByOthers && !confirmed.has(versionId)) unconfirmed.push(text);
    plan.publish.push(text);
  }
  if (unconfirmed.length > 0) {
    throw new SiteTextsByOthersError(await readSiteTextsByOthersWithDb(db, unconfirmed));
  }
  return plan;
}

/** Moves the published pointers the plan names and clears the submissions it answers. */
export async function applySiteTreeTextsPlanWithDb(db: DbQueryable, plan: SiteTreeTextsPlan) {
  if (plan.publish.length > 0) {
    await db.query(
      `UPDATE phis.site_content c
       SET published_version_id = x.version_id,
           status = $3,
           published_at = CASE WHEN c.published_version_id IS DISTINCT FROM x.version_id
                               THEN NOW() ELSE c.published_at END,
           submitted_version_id = NULL,
           updated_at = NOW()
       FROM unnest($1::int[], $2::int[]) AS x(content_id, version_id)
       WHERE c.id = x.content_id`,
      [
        plan.publish.map((text) => text.contentId),
        plan.publish.map((text) => text.versionId),
        SITE_CONTENT_STATUS_PUBLISHED,
      ],
    );
  }
  await clearSiteTextSubmissionsWithDb(db, plan.clearSubmissionOf);
}

/**
 * Puts forward the current version of every text of `tree` that is not the published one, others' included.
 * `dropped` is what an earlier submission held and neither this tree nor the published one shows.
 */
export async function submitSiteTreeTextsWithDb(
  db: DbQueryable,
  siteId: number,
  input: { tree: unknown; previousSubmittedTree: unknown; publishedTree: unknown; deleted: boolean },
): Promise<SitePublishedText[]> {
  const shown = new Set(input.deleted ? [] : readSiteTreeBoundInstanceIds(input.tree));
  const stillVisible = new Set([...shown, ...readSiteTreeBoundInstanceIds(input.publishedTree)]);
  const dropped = readSiteTreeBoundInstanceIds(input.previousSubmittedTree).filter((id) => !stillVisible.has(id));
  const rows = await lockSiteTreeTextsWithDb(db, siteId, [...shown, ...dropped]);
  const submitted = rows.flatMap((row) =>
    shown.has(row.instance_id) && row.current_version_id != null && row.current_version_id !== row.published_version_id
      ? [{ contentId: row.id, instanceId: row.instance_id, versionId: row.current_version_id }]
      : []);
  if (submitted.length > 0) {
    await db.query(
      `UPDATE phis.site_content c
       SET submitted_version_id = x.version_id,
           updated_at = NOW()
       FROM unnest($1::int[], $2::int[]) AS x(content_id, version_id)
       WHERE c.id = x.content_id`,
      [submitted.map((text) => text.contentId), submitted.map((text) => text.versionId)],
    );
  }
  await clearSiteTextSubmissionsWithDb(
    db,
    rows.filter((row) => !shown.has(row.instance_id)).map((row) => row.id),
  );
  return submitted;
}

/** Takes back the submissions of every text of `tree`. Nothing is deleted. */
export async function withdrawSiteTreeTextsWithDb(db: DbQueryable, siteId: number, tree: unknown) {
  const rows = await lockSiteTreeTextsWithDb(db, siteId, readSiteTreeBoundInstanceIds(tree));
  await clearSiteTextSubmissionsWithDb(db, rows.map((row) => row.id));
}
