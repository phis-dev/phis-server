import "server-only";

import {
  readSiteContentPerson,
  siteContentPersonSql,
  toSiteContentIso,
  type SiteContentPerson,
  type SiteContentPersonColumns,
} from "@/db/site-content-people";
import { readSiteWidgetContentPlaces, type SiteWidgetContentPlaceView } from "@/db/site-content-places";
import {
  SITE_CONTENT_FLAG_WITHDRAWN,
  SITE_CONTENT_TYPE_HTML,
  SITE_CONTENT_TYPE_MARKDOWN,
  SITE_CONTENT_TYPE_TEXT,
} from "@/db/site-content";
import { userDisplayNameSql } from "@/db/user-profiles";
import { getPool } from "@/lib/db";

/* The Editor's Texts list: every Widget text of a Site, to find one without knowing its Page (CONTENT.md). */

export const SITE_TEXT_STATES = ["published", "draft", "submitted", "withdrawn"] as const;
export type SiteTextState = (typeof SITE_TEXT_STATES)[number];

export const SITE_TEXT_SORT_KEYS = ["text", "state", "writtenBy", "writtenAt"] as const;
export type SiteTextSortKey = (typeof SITE_TEXT_SORT_KEYS)[number];

export type SiteTextRecord = {
  contentId: number;
  instanceId: string;
  storage: "text" | "html" | "markdown";
  /** The current words as written, in the Site's source language. */
  value: string;
  currentVersionId: number;
  publishedVersionId: number | null;
  submittedVersionId: number | null;
  state: SiteTextState;
  /** Taken off the live Site; a submission on it still reads `submitted`. */
  withdrawn: boolean;
  place: SiteWidgetContentPlaceView | null;
  writtenAt: string;
  writtenBy: SiteContentPerson | null;
};

const STORAGE_BY_TYPE: Record<number, SiteTextRecord["storage"]> = {
  [SITE_CONTENT_TYPE_TEXT]: "text",
  [SITE_CONTENT_TYPE_HTML]: "html",
  [SITE_CONTENT_TYPE_MARKDOWN]: "markdown",
};

const STATE_SQL = `CASE WHEN c.submitted_version_id IS NOT NULL THEN 'submitted'
                        WHEN (c.flags & ${SITE_CONTENT_FLAG_WITHDRAWN}) <> 0 THEN 'withdrawn'
                        WHEN c.current_version_id = c.published_version_id THEN 'published'
                        ELSE 'draft' END`;

/** `area` filters by the Area the text's place names; a text without a place is in none. */
export async function listSiteTexts(input: {
  siteId: number;
  state: SiteTextState | null;
  area: string | null;
  search: string;
  page: number;
  pageSize: number;
  sortKey: SiteTextSortKey | null;
  sortOrder: "ascend" | "descend" | null;
}): Promise<{ rows: SiteTextRecord[]; total: number; page: number; pageSize: number }> {
  const writer = siteContentPersonSql("v.created_by_user_id");
  const direction = input.sortOrder === "ascend" ? "ASC" : "DESC";
  const sortExpression = {
    text: "lower(msg.msg)",
    state: STATE_SQL,
    writtenBy: `lower(COALESCE(${userDisplayNameSql("person_profile")}, person_directory.email_normalized, ''))`,
    writtenAt: "v.created_at",
  }[input.sortKey ?? "writtenAt"];
  const orderDirection = input.sortKey ? direction : "DESC";
  const pattern = input.search ? `%${input.search.replace(/[\\%_]/g, "\\$&")}%` : null;

  const { rows } = await getPool().query<SiteContentPersonColumns & {
    total_count: string;
    id: number;
    instance_id: string;
    type: number;
    meta: unknown;
    current_version_id: number;
    published_version_id: number | null;
    submitted_version_id: number | null;
    state: SiteTextState;
    withdrawn: boolean;
    written_at: Date;
    value: string;
  }>(
    `SELECT COUNT(*) OVER () AS total_count,
            c.id, c.instance_id, c.type, c.meta,
            c.current_version_id, c.published_version_id, c.submitted_version_id,
            ${STATE_SQL} AS state, (c.flags & ${SITE_CONTENT_FLAG_WITHDRAWN}) <> 0 AS withdrawn, v.created_at AS written_at, msg.msg AS value,
            ${writer.columns}
     FROM phis.site_content c
     JOIN phis.site_content_versions v ON v.id = c.current_version_id
     JOIN phis.site_content_version_text xt
       ON xt.version_id = v.id
      AND xt.field_name = CASE c.type WHEN $2 THEN 'text' WHEN $3 THEN 'html' ELSE 'markdown' END
     JOIN phis.tr_site_msg msg ON msg.id = xt.msg_id
     ${writer.joins}
     WHERE c.site_id = $1
       AND c.instance_id IS NOT NULL
       AND c.type IN ($2, $3, $4)
       AND ($5::text IS NULL OR ${STATE_SQL} = $5)
       AND ($6::text IS NULL OR c.meta #>> '{place,area}' = $6)
       AND ($7::text IS NULL OR msg.msg ILIKE $7)
     ORDER BY ${sortExpression} ${orderDirection}, c.id ${orderDirection}
     LIMIT $8 OFFSET $9`,
    [
      input.siteId,
      SITE_CONTENT_TYPE_TEXT,
      SITE_CONTENT_TYPE_HTML,
      SITE_CONTENT_TYPE_MARKDOWN,
      input.state,
      input.area,
      pattern,
      input.pageSize,
      (input.page - 1) * input.pageSize,
    ],
  );
  const places = await readSiteWidgetContentPlaces(input.siteId, rows.map((row) => row.meta));

  return {
    rows: rows.map((row, index) => ({
      contentId: row.id,
      instanceId: row.instance_id,
      storage: STORAGE_BY_TYPE[row.type]!,
      value: row.value,
      currentVersionId: row.current_version_id,
      publishedVersionId: row.published_version_id,
      submittedVersionId: row.submitted_version_id,
      state: row.state,
      withdrawn: row.withdrawn,
      place: places[index]!,
      writtenAt: toSiteContentIso(row.written_at),
      writtenBy: readSiteContentPerson(row),
    })),
    total: Number(rows[0]?.total_count ?? 0),
    page: input.page,
    pageSize: input.pageSize,
  };
}
