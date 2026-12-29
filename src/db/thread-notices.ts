import "server-only";

import type { PoolClient } from "pg";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";
import { PhisNoticeFlag, PhisNoticeSeverity, type PhisNoticeSeverityValue, type PhisNoticeState } from "@phis/contracts/notices";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";
import { PhisThreadKind, PhisThreadStatus } from "@phis/contracts/threads";

import { phiEffectiveCoreRoleFlagsSql, phiLadderStandingRowsSql } from "@/db/ladder-grants.mts";
import { PHI_CORE_LADDER_ROLES } from "@/lib/authorization";
import { PHIS_THREAD_AUTHOR_KIND_SYSTEM } from "@/lib/constants/threads";
import { USER_SITE_FLAG_DISABLED } from "@/lib/user-site-flags";

/**
 * Notices: the one thread of kind `Notice` per sender, topic and key on a Site, and who it is for
 * (design/THREADS.md, "Notices"; `@phis/contracts/notices`).
 *
 * A notice has no participants. Who is addressed is read from its audience whenever the thread is read:
 * Staff whose standing on the audience's ladder reaches its level or holds one of its duties -- their own
 * grant or a Team's, the membership enabled, the ladder counting on the Site -- and the Site's Admins
 * where nobody does. The Admin may open every notice, as they hold every level of every ladder. The SQL
 * of both questions is here, so the inbox, the reader, the unread count and the mail ask the same one.
 */

type DbQueryable = Pick<PoolClient, "query">;

/** Core's own notices are sent under Core's provider id. */
export const PHIS_NOTICE_CORE_PROVIDER_ID = PHI_CORE_ROLE_PROVIDER_ID;

/** Who a notice is for, as stored: a ladder and a level or a duty mask, or `ladderKey` null for the Admins. */
export type PhisNoticeAudienceRow = {
  ladderKey: string | null;
  /** Cumulative level flags (1, 3, 7, 15); 0 where the audience is a duty. */
  minLevel: number;
  /** `1 << bit`; 0 where the audience is a level. */
  duties: number;
};

/**
 * What a raise or a resolve wrote into a notice message's `meta.notice`, so it can be rendered again. An
 * `escalated` message -- an open notice whose topic now declares a higher severity -- names that severity
 * (`PhisNoticeSeverity`) and carries Core's line saying so before the topic's lines.
 */
export type PhisNoticeMessageMeta = {
  topic: string;
  key: string | null;
  event: "opened" | "reopened" | "escalated" | "resolved";
  params: Record<string, string>;
  severity?: PhisNoticeSeverityValue;
};

/** The events of the messages that carry a raise's lines: the latest of them shows the notice's current values. */
const RAISE_EVENTS_SQL = "('opened', 'reopened', 'escalated')";

type NoticeRow = {
  thread_id: number;
  site_id: number;
  provider_id: string;
  topic: string;
  topic_key: string;
  ladder_key: string | null;
  min_level: number;
  duties: number;
  severity: number;
  flags: number;
  occurrences: number;
  params: Record<string, string>;
  first_raised_at: string;
  last_raised_at: string;
  resolved_at: string | null;
  last_mailed_at: string | null;
};

export type PhisStoredNotice = {
  threadId: number;
  siteId: number;
  providerId: string;
  topic: string;
  key: string | null;
  audience: PhisNoticeAudienceRow;
  severity: PhisNoticeSeverityValue;
  flags: number;
  occurrences: number;
  params: Record<string, string>;
  firstRaisedAt: string;
  lastRaisedAt: string;
  resolvedAt: string | null;
  lastMailedAt: string | null;
};

const NOTICE_COLUMNS = `notice.thread_id, notice.site_id, notice.provider_id, notice.topic, notice.topic_key,
  notice.ladder_key, notice.min_level, notice.duties, notice.severity, notice.flags, notice.occurrences,
  notice.params, notice.first_raised_at, notice.last_raised_at, notice.resolved_at, notice.last_mailed_at`;

function toIso(value: string | Date | null) {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapNotice(row: NoticeRow): PhisStoredNotice {
  return {
    threadId: row.thread_id,
    siteId: row.site_id,
    providerId: row.provider_id,
    topic: row.topic,
    key: row.topic_key === "" ? null : row.topic_key,
    audience: { ladderKey: row.ladder_key, minLevel: row.min_level, duties: row.duties },
    severity: row.severity as PhisNoticeSeverityValue,
    flags: row.flags,
    occurrences: row.occurrences,
    params: row.params ?? {},
    firstRaisedAt: toIso(row.first_raised_at)!,
    lastRaisedAt: toIso(row.last_raised_at)!,
    resolvedAt: toIso(row.resolved_at),
    lastMailedAt: toIso(row.last_mailed_at),
  };
}

/** A stored notice as the sender reads it (`PhisNoticeState`). */
export function projectPhisNoticeState(notice: PhisStoredNotice): PhisNoticeState {
  return {
    topic: notice.topic,
    key: notice.key,
    severity: notice.severity,
    flags: notice.flags,
    occurrences: notice.occurrences,
    firstRaisedAt: notice.firstRaisedAt,
    lastRaisedAt: notice.lastRaisedAt,
    resolvedAt: notice.resolvedAt,
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* Who is addressed                                                                                  */
/* ------------------------------------------------------------------------------------------------ */

/**
 * The Area role a Core ladder needs on top of being Staff, as one integer expression over the notice's
 * ladder: `PHI_CORE_LADDER_ROLES` for Core's ladders, every bit (any Core role, i.e. Staff) for an
 * Add-on's. A level on `core:accounting` held by somebody who is no longer an Accountant counts for nothing.
 */
function requiredRoleMaskSql(noticeRef: string) {
  const cases = Object.entries(PHI_CORE_LADDER_ROLES)
    .map(([ladder, role]) => `WHEN '${ladder.replaceAll("'", "''")}' THEN ${role}`)
    .join(" ");
  return `(CASE ${noticeRef}.ladder_key ${cases} ELSE -1 END)`;
}

/**
 * Whether `userRef` holds a notice's audience: an enabled member, Staff (with the Area role a Core ladder
 * needs), standing on the notice's ladder at `min_level` or above, or holding one of `duties` -- a
 * Manager holds every duty. Own grant and Team grants alike (`phiLadderStandingRowsSql`). Levels are
 * cumulative flags, so `>=` is "at least".
 *
 * `countingParam` names a `text[]` of the ladders that count on the Site (`listPhiCountingLadders`): a
 * grant on an Add-on's ladder counts for nothing while the Add-on is not here. Null leaves that question
 * to the caller (`readThreadRow` asks it for the one row that is a notice).
 */
export function phisNoticeHolderSql(noticeRef: string, userRef: string, countingParam: string | null) {
  return `(
    ${noticeRef}.ladder_key IS NOT NULL
    ${countingParam ? `AND ${noticeRef}.ladder_key = ANY(${countingParam}::text[])` : ""}
    AND EXISTS (
      SELECT 1 FROM phis.user_site_memberships holder_membership
      WHERE holder_membership.site_id = ${noticeRef}.site_id AND holder_membership.user_id = ${userRef}
        AND (holder_membership.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0
    )
    AND ${holderStandsSql(noticeRef, userRef)}
  )`;
}

/** The half of `phisNoticeHolderSql` after the membership: the Core role the ladder needs, and the standing. */
function holderStandsSql(noticeRef: string, userRef: string) {
  return `((${phiEffectiveCoreRoleFlagsSql(`${noticeRef}.site_id`, userRef)} & ${requiredRoleMaskSql(noticeRef)}) <> 0
    AND EXISTS (
      SELECT 1 FROM (${phiLadderStandingRowsSql(`${noticeRef}.site_id`, userRef)}) AS notice_standing
      WHERE ${standingMeetsSql("notice_standing", noticeRef)}
    ))`;
}

/** Whether one row of standing (`phiLadderStandingRowsSql`) meets a notice's audience: its level, or one of its duties. */
function standingMeetsSql(standingRef: string, noticeRef: string) {
  return `(${standingRef}.ladder_key = ${noticeRef}.ladder_key
    AND ((${noticeRef}.min_level > 0 AND ${standingRef}.level >= ${noticeRef}.min_level)
      OR (${noticeRef}.duties <> 0 AND ((${standingRef}.duties & ${noticeRef}.duties) <> 0
        OR ${standingRef}.level >= ${PhiGroupMembershipFlags.Manager}))))`;
}

/**
 * Whether anybody holds a notice's audience (`phisNoticeHolderSql`). Asked of the people who hold any grant
 * on its ladder -- their own, or a Team's they stand in -- rather than of every member of the Site, which is
 * what keeps the Admins' fallback from walking a Site's customers; their membership is joined by user, so
 * the walk starts at the grants.
 */
function noticeHasHolderSql(noticeRef: string, countingParam: string) {
  // OFFSET 0 keeps the enabled candidates a set of their own: flattened, the planner may walk the Site's
  // memberships and ask each candidate's standing once per membership row.
  return `(${noticeRef}.ladder_key = ANY(${countingParam}::text[]) AND EXISTS (
    SELECT 1 FROM (
      SELECT candidate.user_id
      FROM (
        SELECT own_grant.user_id
        FROM phis.site_ladder_grants own_grant
        WHERE own_grant.site_id = ${noticeRef}.site_id AND own_grant.ladder_key = ${noticeRef}.ladder_key
        UNION
        SELECT team_member.user_id
        FROM phis.site_team_ladder_grants team_grant
        JOIN phis.site_group_members team_member
          ON team_member.group_id = team_grant.group_id AND team_member.site_id = team_grant.site_id
        WHERE team_grant.site_id = ${noticeRef}.site_id AND team_grant.ladder_key = ${noticeRef}.ladder_key
      ) AS candidate
      JOIN phis.user_site_memberships holder_membership
        ON holder_membership.user_id = candidate.user_id AND holder_membership.site_id = ${noticeRef}.site_id
       AND (holder_membership.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0
      OFFSET 0
    ) AS enabled_candidate
    WHERE ${holderStandsSql(noticeRef, "enabled_candidate.user_id")}
  ))`;
}

/** Whether `userRef` is an Admin of the notice's Site, with an enabled membership. */
function noticeAdminSql(noticeRef: string, userRef: string) {
  return `(EXISTS (
      SELECT 1 FROM phis.user_site_memberships admin_membership
      WHERE admin_membership.site_id = ${noticeRef}.site_id AND admin_membership.user_id = ${userRef}
        AND (admin_membership.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0
    )
    AND (${phiEffectiveCoreRoleFlagsSql(`${noticeRef}.site_id`, userRef)} & ${PhiBaseRole.Admin}) <> 0)`;
}

/*
 * Who is addressed by a notice -- listed in their inbox, counted unread, mailed: whoever holds its audience,
 * and an Admin where nobody does (no grant, the ladder not counting, every holder disabled, or an audience of
 * Admins only). Asked of one reader over all of a Site's notices (the inbox) and of all people over one
 * notice (the mail), and in neither case per notice and person: for the inbox the reader's membership, Core
 * roles and standing are read once (`notice_viewer`, `notice_viewer_standing`), and whether an audience has a
 * holder once per distinct ladder, level and duties (`notice_held_audience`) -- a Site's notices share a
 * handful of audiences. The CTEs are written by `phisNoticeInboxCtesSql` and read by `phisNoticeInboxSql`.
 */
const INBOX_VIEWER = "notice_viewer";
const INBOX_VIEWER_STANDING = "notice_viewer_standing";
const INBOX_HELD_AUDIENCE = "notice_held_audience";

/** Whether the inbox's reader is an enabled Admin of the Site, read from `notice_viewer`. */
const INBOX_VIEWER_ADMIN_SQL = `EXISTS (
    SELECT 1 FROM ${INBOX_VIEWER} viewer_admin
    WHERE viewer_admin.enabled AND (viewer_admin.role_flags & ${PhiBaseRole.Admin}) <> 0
  )`;

/**
 * The CTEs (without `WITH`) one reader's inbox of notices reads: the reader on the Site, their standing, and
 * the audiences on a counting ladder that somebody holds -- asked only where the reader is an Admin, the one
 * reader the answer changes anything for.
 */
export function phisNoticeInboxCtesSql(siteParam: string, userParam: string, countingParam: string) {
  return `${INBOX_VIEWER} AS MATERIALIZED (
      SELECT EXISTS (
               SELECT 1 FROM phis.user_site_memberships viewer_membership
               WHERE viewer_membership.site_id = ${siteParam} AND viewer_membership.user_id = ${userParam}
                 AND (viewer_membership.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0
             ) AS enabled,
             ${phiEffectiveCoreRoleFlagsSql(siteParam, userParam)}::int AS role_flags
    ),
    ${INBOX_VIEWER_STANDING} AS MATERIALIZED (${phiLadderStandingRowsSql(siteParam, userParam)}),
    ${INBOX_HELD_AUDIENCE} AS MATERIALIZED (
      SELECT audience.ladder_key, audience.min_level, audience.duties
      FROM (
        SELECT DISTINCT notice_audience.site_id, notice_audience.ladder_key, notice_audience.min_level, notice_audience.duties
        FROM phis.thread_notices notice_audience
        WHERE notice_audience.site_id = ${siteParam} AND notice_audience.ladder_key = ANY(${countingParam}::text[])
      ) AS audience
      WHERE ${INBOX_VIEWER_ADMIN_SQL} AND ${noticeHasHolderSql("audience", countingParam)}
    )`;
}

/**
 * Whether the inbox's reader is addressed by the notice row `noticeRef` (a `thread_notices` row, or the
 * nulls of a left join where a thread is no notice), over the CTEs of `phisNoticeInboxCtesSql`.
 */
export function phisNoticeInboxSql(noticeRef: string, countingParam: string) {
  const holds = `(${noticeRef}.ladder_key IS NOT NULL
      AND ${noticeRef}.ladder_key = ANY(${countingParam}::text[])
      AND EXISTS (
        SELECT 1 FROM ${INBOX_VIEWER} viewer_role
        WHERE viewer_role.enabled AND (viewer_role.role_flags & ${requiredRoleMaskSql(noticeRef)}) <> 0
      )
      AND EXISTS (SELECT 1 FROM ${INBOX_VIEWER_STANDING} viewer_standing WHERE ${standingMeetsSql("viewer_standing", noticeRef)}))`;
  const held = `EXISTS (
      SELECT 1 FROM ${INBOX_HELD_AUDIENCE} held
      WHERE held.ladder_key = ${noticeRef}.ladder_key AND held.min_level = ${noticeRef}.min_level AND held.duties = ${noticeRef}.duties
    )`;
  return `(${noticeRef}.thread_id IS NOT NULL
    AND (${holds} OR (${INBOX_VIEWER_ADMIN_SQL} AND NOT (${noticeRef}.ladder_key IS NOT NULL AND ${held}))))`;
}

/**
 * Whether one person may open the notice of thread `threadRef` by its id: whoever holds its audience,
 * and always the Admin. Without the counting question, which `readThreadRow` asks for the one row.
 */
export function phisNoticeReachSql(threadRef: string, userRef: string) {
  return `EXISTS (
    SELECT 1 FROM phis.thread_notices reach_notice
    WHERE reach_notice.thread_id = ${threadRef}.id
      AND (${noticeAdminSql("reach_notice", userRef)} OR ${phisNoticeHolderSql("reach_notice", userRef, null)})
  )`;
}

/**
 * Whether one person may open one notice once the ladders that count are known: the reach above with
 * the counting question asked. Read for a row `readThreadRow` already found by the reach without it.
 */
export async function mayReachPhisNotice(
  db: DbQueryable,
  input: { threadId: number; userId: number; counting: readonly string[] },
) {
  const { rows } = await db.query<{ reaches: boolean }>(
    `SELECT (${noticeAdminSql("notice", "$2::int")} OR ${phisNoticeHolderSql("notice", "$2::int", "$3")}) AS reaches
     FROM phis.thread_notices notice
     WHERE notice.thread_id = $1`,
    [input.threadId, input.userId, input.counting],
  );
  return rows[0]?.reaches === true;
}

/**
 * Everybody one notice addresses now, by user id with their effective Core role flags: who is mailed about it,
 * and which Areas they enter (the mail's link, `phisStaffNoticeMailArea`). Whether the audience has a holder
 * is asked once, and only of who can be addressed at all: the people holding
 * a grant on its ladder (their own or a Team's) and, where nobody holds it, the Site's Admins (an own claim:
 * `PHI_TEAM_GRANTABLE_ROLE_MASK` keeps Admin from Teams) -- never every customer of the Site.
 */
export async function listPhisNoticeAddressees(
  db: DbQueryable,
  input: { siteId: number; threadId: number; counting: readonly string[] },
): Promise<{ userId: number; coreRoleFlags: number }[]> {
  const { rows } = await db.query<{ user_id: number; core_role_flags: number }>(
    `WITH notice AS MATERIALIZED (
       SELECT addressed.*,
              (addressed.ladder_key IS NOT NULL AND ${noticeHasHolderSql("addressed", "$3")}) AS held
       FROM phis.thread_notices addressed
       WHERE addressed.thread_id = $2 AND addressed.site_id = $1
     ),
     candidate AS (
       SELECT own_grant.user_id FROM notice JOIN phis.site_ladder_grants own_grant
         ON own_grant.site_id = notice.site_id AND own_grant.ladder_key = notice.ladder_key
       UNION
       SELECT team_member.user_id FROM notice
       JOIN phis.site_team_ladder_grants team_grant
         ON team_grant.site_id = notice.site_id AND team_grant.ladder_key = notice.ladder_key
       JOIN phis.site_group_members team_member
         ON team_member.group_id = team_grant.group_id AND team_member.site_id = team_grant.site_id
       UNION
       -- Admin is an account's own claim only: a Team never carries it.
       SELECT own_claim.user_id FROM notice JOIN phis.user_site_role_claims own_claim
         ON own_claim.site_id = notice.site_id AND own_claim.provider_id = '${PHI_CORE_ROLE_PROVIDER_ID}'
        AND (own_claim.role_flags & ${PhiBaseRole.Admin}) <> 0
       WHERE NOT notice.held
     )
     SELECT membership.user_id,
            ${phiEffectiveCoreRoleFlagsSql("notice.site_id", "membership.user_id")}::int AS core_role_flags
     FROM notice
     JOIN candidate ON TRUE
     JOIN phis.user_site_memberships membership
       ON membership.site_id = notice.site_id AND membership.user_id = candidate.user_id
     WHERE (membership.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0
       AND (${phisNoticeHolderSql("notice", "membership.user_id", "$3")}
         OR (NOT notice.held AND ${noticeAdminSql("notice", "membership.user_id")}))
     ORDER BY membership.user_id`,
    [input.siteId, input.threadId, input.counting],
  );
  return rows.map((row) => ({ userId: row.user_id, coreRoleFlags: row.core_role_flags }));
}

/* ------------------------------------------------------------------------------------------------ */
/* Raising and resolving                                                                             */
/* ------------------------------------------------------------------------------------------------ */

/**
 * Serializes raising for one sender on one Site, for the rest of the transaction: the limits are counts,
 * and two raises of new keys checking them at once would both pass.
 */
export async function lockPhisNoticeSender(db: DbQueryable, siteId: number, providerId: string) {
  await db.query(
    `SELECT pg_advisory_xact_lock(hashtext('phis.thread_notices'), hashtext($1::text || ':' || $2::text))`,
    [siteId, providerId],
  );
}

export async function readPhisNoticeForUpdate(
  db: DbQueryable,
  input: { siteId: number; providerId: string; topic: string; key: string | null },
) {
  const { rows } = await db.query<NoticeRow>(
    `SELECT ${NOTICE_COLUMNS}
     FROM phis.thread_notices notice
     WHERE notice.site_id = $1 AND notice.provider_id = $2 AND notice.topic = $3 AND notice.topic_key = $4
     FOR UPDATE`,
    [input.siteId, input.providerId, input.topic, input.key ?? ""],
  );
  return rows[0] ? mapNotice(rows[0]) : null;
}

/** How many notices of one sender are open on a Site, and how many keys of one of its topics. */
export async function countOpenPhisNotices(
  db: DbQueryable,
  input: { siteId: number; providerId: string; topic: string },
) {
  const { rows } = await db.query<{ open: number; topic_open: number }>(
    `SELECT COUNT(*)::int AS open, (COUNT(*) FILTER (WHERE topic = $3))::int AS topic_open
     FROM phis.thread_notices
     WHERE site_id = $1 AND provider_id = $2 AND (flags & ${PhisNoticeFlag.Resolved}) = 0`,
    [input.siteId, input.providerId, input.topic],
  );
  return { open: rows[0]?.open ?? 0, topicOpen: rows[0]?.topic_open ?? 0 };
}

type NoticeMessageInput = {
  bodyText: string;
  bodyMarkdown: string;
  sourceLang: string | null;
  meta: PhisNoticeMessageMeta;
};

/**
 * A message of a notice: written by the system (`author_kind` system -- the sender is the notice's
 * `provider_id`, as a system message names no provider), its words in the sender's source language and
 * `meta.notice` naming what it rendered, so a reader in another language is shown the same lines in
 * theirs. Nobody has read it, so it is unread for everybody addressed; no Add-on is told, as `threads:v1`
 * never reaches a notice.
 */
async function insertNoticeMessage(db: DbQueryable, threadId: number, input: NoticeMessageInput) {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO phis.thread_messages (thread_id, author_kind, author_user_id, author_provider_id, body_text,
                                       body_markdown, source_lang, flags, meta)
     VALUES ($1, $2, NULL, NULL, $3, $4, $5, 0, $6::jsonb)
     RETURNING id`,
    [
      threadId,
      PHIS_THREAD_AUTHOR_KIND_SYSTEM,
      input.bodyText,
      input.bodyMarkdown,
      input.sourceLang,
      JSON.stringify({ notice: input.meta }),
    ],
  );
  return rows[0]!.id;
}

/**
 * Opens the thread of a new notice: the thread (kind `Notice`, open, its subject in the sender's source
 * language), its opening message and the notice row, on the caller's transaction.
 */
export async function insertPhisNotice(
  db: DbQueryable,
  input: {
    siteId: number;
    providerId: string;
    topic: string;
    key: string | null;
    audience: PhisNoticeAudienceRow;
    severity: PhisNoticeSeverityValue;
    params: Record<string, string>;
    subject: string;
    message: NoticeMessageInput;
    /** Whether this opening is mailed: `last_mailed_at` is written with it. */
    mailed: boolean;
  },
) {
  const { rows: threads } = await db.query<{ id: number }>(
    `INSERT INTO phis.threads (site_id, kind, status, subject, flags)
     VALUES ($1, $2, $3, $4, 0)
     RETURNING id`,
    [input.siteId, PhisThreadKind.Notice, PhisThreadStatus.Open, input.subject.slice(0, 255)],
  );
  const threadId = threads[0]!.id;
  const messageId = await insertNoticeMessage(db, threadId, input.message);
  await db.query(
    `UPDATE phis.threads SET last_message_id = $2, last_public_message_id = $2, updated_at = NOW() WHERE id = $1`,
    [threadId, messageId],
  );
  const { rows } = await db.query<NoticeRow>(
    `INSERT INTO phis.thread_notices AS notice (thread_id, site_id, provider_id, topic, topic_key, ladder_key,
                                                min_level, duties, severity, params, last_mailed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, CASE WHEN $11 THEN NOW() END)
     RETURNING ${NOTICE_COLUMNS}`,
    [
      threadId,
      input.siteId,
      input.providerId,
      input.topic,
      input.key ?? "",
      input.audience.ladderKey,
      input.audience.minLevel,
      input.audience.duties,
      input.severity,
      JSON.stringify(input.params),
      input.mailed,
    ],
  );
  return { notice: mapNotice(rows[0]!), messageId };
}

/**
 * A repeat of an open notice: one statement, no new message, nobody's unread moves. The audience and the
 * severity follow the declaration of this raise, as the manifest may have changed since the opening (a
 * severity that rose is `escalatePhisNotice` instead). The latest message carrying the raise's lines --
 * the opening, reopening or escalation of this cycle -- is brought to the values of this raise with it:
 * `meta.notice.params` and its text in the sender's language (`lines`, rendered with them; an
 * escalation keeps its first paragraph, Core's line), so the subject, the thread, a reader in another
 * language and a mail still owed all show the same, current values.
 */
export async function repeatPhisNotice(
  db: DbQueryable,
  input: {
    threadId: number;
    audience: PhisNoticeAudienceRow;
    severity: PhisNoticeSeverityValue;
    params: Record<string, string>;
    lines: { text: string; markdown: string };
  },
) {
  const { rows } = await db.query<NoticeRow>(
    `WITH notice AS (
       UPDATE phis.thread_notices AS notice
       SET occurrences = notice.occurrences + 1, last_raised_at = NOW(), params = $2::jsonb,
           ladder_key = $3, min_level = $4, duties = $5, severity = $6
       WHERE notice.thread_id = $1
       RETURNING ${NOTICE_COLUMNS}
     ),
     current_message AS (
       SELECT message.id FROM phis.thread_messages message
       WHERE message.thread_id = $1 AND message.meta #>> '{notice,event}' IN ${RAISE_EVENTS_SQL}
       ORDER BY message.id DESC
       LIMIT 1
     ),
     refreshed AS (
       UPDATE phis.thread_messages message
       SET meta = jsonb_set(message.meta, '{notice,params}', $2::jsonb),
           body_text = CASE WHEN message.meta #>> '{notice,event}' = 'escalated'
             THEN split_part(message.body_text, E'\n\n', 1) || E'\n\n' || $7 ELSE $7 END,
           body_markdown = CASE WHEN message.meta #>> '{notice,event}' = 'escalated'
             THEN split_part(message.body_markdown, E'\n\n', 1) || E'\n\n' || $8 ELSE $8 END
       FROM current_message
       WHERE message.id = current_message.id
       RETURNING message.id
     )
     -- A data-modifying CTE runs whether or not it is read: the message is refreshed with the notice.
     SELECT notice.* FROM notice`,
    [input.threadId, JSON.stringify(input.params), input.audience.ladderKey, input.audience.minLevel,
      input.audience.duties, input.severity, input.lines.text, input.lines.markdown],
  );
  return mapNotice(rows[0]!);
}

/**
 * An open notice whose topic now declares a higher severity: a message saying so with the topic's lines, the
 * thread unread again for everybody addressed, the severity, audience and values of this raise, counted as
 * a raise. `mailed` (a Warning or an Error) writes `last_mailed_at`; the daily limit of a reopening does not
 * apply, as a severity rises once.
 */
export async function escalatePhisNotice(
  db: DbQueryable,
  input: {
    threadId: number;
    audience: PhisNoticeAudienceRow;
    severity: PhisNoticeSeverityValue;
    params: Record<string, string>;
    message: NoticeMessageInput;
    mailed: boolean;
  },
) {
  const messageId = await insertNoticeMessage(db, input.threadId, input.message);
  await db.query(
    `UPDATE phis.threads SET last_message_id = $2, last_public_message_id = $2, updated_at = NOW() WHERE id = $1`,
    [input.threadId, messageId],
  );
  const { rows } = await db.query<NoticeRow>(
    `UPDATE phis.thread_notices AS notice
     SET occurrences = notice.occurrences + 1, last_raised_at = NOW(), params = $2::jsonb,
         ladder_key = $3, min_level = $4, duties = $5, severity = $6,
         last_mailed_at = CASE WHEN $7 THEN NOW() ELSE notice.last_mailed_at END
     WHERE notice.thread_id = $1
     RETURNING ${NOTICE_COLUMNS}`,
    [input.threadId, JSON.stringify(input.params), input.audience.ladderKey, input.audience.minLevel,
      input.audience.duties, input.severity, input.mailed],
  );
  return { notice: mapNotice(rows[0]!), messageId };
}

/**
 * Reopens a resolved notice in its own thread: a new message from the topic's lines, the thread open
 * again and unread for everybody addressed, the counter and the first raise starting over. `resolved_at`
 * stays, as when it was last resolved.
 */
export async function reopenPhisNotice(
  db: DbQueryable,
  input: {
    threadId: number;
    audience: PhisNoticeAudienceRow;
    severity: PhisNoticeSeverityValue;
    params: Record<string, string>;
    message: NoticeMessageInput;
    mailed: boolean;
  },
) {
  const messageId = await insertNoticeMessage(db, input.threadId, input.message);
  await db.query(
    `UPDATE phis.threads
     SET status = $2, last_message_id = $3, last_public_message_id = $3, updated_at = NOW()
     WHERE id = $1`,
    [input.threadId, PhisThreadStatus.Open, messageId],
  );
  const { rows } = await db.query<NoticeRow>(
    `UPDATE phis.thread_notices AS notice
     SET flags = notice.flags & ~${PhisNoticeFlag.Resolved}, occurrences = 1, first_raised_at = NOW(),
         last_raised_at = NOW(), params = $2::jsonb, ladder_key = $3, min_level = $4, duties = $5, severity = $6,
         last_mailed_at = CASE WHEN $7 THEN NOW() ELSE notice.last_mailed_at END
     WHERE notice.thread_id = $1
     RETURNING ${NOTICE_COLUMNS}`,
    [input.threadId, JSON.stringify(input.params), input.audience.ladderKey, input.audience.minLevel,
      input.audience.duties, input.severity, input.mailed],
  );
  return { notice: mapNotice(rows[0]!), messageId };
}

/**
 * Resolves an open notice: the closing message, `Resolved`, the thread archived -- a resolved notice
 * takes no replies, and the next raise of the same cause opens it again.
 */
export async function resolveStoredPhisNotice(
  db: DbQueryable,
  input: { threadId: number; message: NoticeMessageInput; mailed: boolean },
) {
  const messageId = await insertNoticeMessage(db, input.threadId, input.message);
  await db.query(
    `UPDATE phis.threads
     SET status = $2, last_message_id = $3, last_public_message_id = $3, updated_at = NOW()
     WHERE id = $1`,
    [input.threadId, PhisThreadStatus.Archived, messageId],
  );
  const { rows } = await db.query<NoticeRow>(
    `UPDATE phis.thread_notices AS notice
     SET flags = notice.flags | ${PhisNoticeFlag.Resolved}, resolved_at = NOW(),
         last_mailed_at = CASE WHEN $2 THEN NOW() ELSE notice.last_mailed_at END
     WHERE notice.thread_id = $1
     RETURNING ${NOTICE_COLUMNS}`,
    [input.threadId, input.mailed],
  );
  return { notice: mapNotice(rows[0]!), messageId };
}

/** One sender's open notices on a Site, oldest first. */
export async function listOpenPhisNotices(db: DbQueryable, siteId: number, providerId: string) {
  const { rows } = await db.query<NoticeRow>(
    `SELECT ${NOTICE_COLUMNS}
     FROM phis.thread_notices notice
     WHERE notice.site_id = $1 AND notice.provider_id = $2 AND (notice.flags & ${PhisNoticeFlag.Resolved}) = 0
     ORDER BY notice.first_raised_at, notice.thread_id`,
    [siteId, providerId],
  );
  return rows.map(mapNotice);
}

/**
 * One sender's open notices of one topic on every Site, for a job that judges a condition across Sites and
 * raises or resolves what changed (`src/lib/notices/core-conditions.ts`). Bounded by the open limit per
 * sender and Site.
 */
export async function listOpenPhisNoticesOfTopic(db: DbQueryable, providerId: string, topic: string) {
  const { rows } = await db.query<NoticeRow>(
    `SELECT ${NOTICE_COLUMNS}
     FROM phis.thread_notices notice
     WHERE notice.provider_id = $1 AND notice.topic = $2 AND (notice.flags & ${PhisNoticeFlag.Resolved}) = 0
     ORDER BY notice.site_id, notice.topic_key`,
    [providerId, topic],
  );
  return rows.map(mapNotice);
}

/** Everybody a notice addresses is mailed about it at most once in this long: a reopening, and again while it stays open. */
export const PHIS_NOTICE_MAIL_INTERVAL_HOURS = 24;

const REMINDER_DUE_SQL = `(notice.flags & ${PhisNoticeFlag.Resolved}) = 0 AND notice.severity > ${PhisNoticeSeverity.Info}
  AND COALESCE(notice.last_mailed_at, notice.first_raised_at) <= NOW() - INTERVAL '${PHIS_NOTICE_MAIL_INTERVAL_HOURS} hours'`;

/**
 * The open Warnings and Errors of every Site and sender whose audience was last mailed a day ago or longer.
 * Bounded by the open limit per sender and Site.
 */
export async function listPhisNoticesDueForReminder(db: DbQueryable): Promise<{ siteId: number; threadId: number }[]> {
  const { rows } = await db.query<{ site_id: number; thread_id: number }>(
    `SELECT notice.site_id, notice.thread_id FROM phis.thread_notices notice WHERE ${REMINDER_DUE_SQL} ORDER BY notice.site_id, notice.thread_id`,
  );
  return rows.map((row) => ({ siteId: row.site_id, threadId: row.thread_id }));
}

/**
 * Takes one notice's reminder of today, on the caller's transaction: `last_mailed_at` moves, and the message of
 * its current raise is answered for the mail. Null where it was resolved or mailed since it was listed.
 */
export async function claimPhisNoticeReminder(db: DbQueryable, threadId: number): Promise<{ messageId: number } | null> {
  const { rows } = await db.query<{ message_id: number }>(
    `UPDATE phis.thread_notices AS notice
     SET last_mailed_at = NOW()
     FROM (
       SELECT message.id AS message_id FROM phis.thread_messages message
       WHERE message.thread_id = $1 AND message.meta #>> '{notice,event}' IN ${RAISE_EVENTS_SQL}
       ORDER BY message.id DESC
       LIMIT 1
     ) current_message
     WHERE notice.thread_id = $1 AND ${REMINDER_DUE_SQL}
     RETURNING current_message.message_id`,
    [threadId],
  );
  return rows[0] ? { messageId: rows[0].message_id } : null;
}

/** The notice of one thread, or null where the thread carries none. */
export async function readPhisNoticeByThread(db: DbQueryable, siteId: number, threadId: number) {
  const { rows } = await db.query<NoticeRow>(
    `SELECT ${NOTICE_COLUMNS} FROM phis.thread_notices notice WHERE notice.site_id = $1 AND notice.thread_id = $2`,
    [siteId, threadId],
  );
  return rows[0] ? mapNotice(rows[0]) : null;
}

/** One message of a notice's thread with what it rendered (`meta.notice`), for its mail. */
export async function readPhisNoticeMessage(db: DbQueryable, threadId: number, messageId: number) {
  const { rows } = await db.query<{ meta: { notice?: PhisNoticeMessageMeta } | null; source_lang: string | null }>(
    `SELECT meta, source_lang FROM phis.thread_messages WHERE id = $1 AND thread_id = $2`,
    [messageId, threadId],
  );
  const row = rows[0];
  if (!row?.meta?.notice) return null;
  return { meta: row.meta.notice, sourceLang: row.source_lang };
}

/** The language a reader is shown notices in: their account's, else the Site's default. */
export async function readPhisNoticeReaderLocale(db: DbQueryable, siteId: number, userId: number) {
  const { rows } = await db.query<{ locale: string | null }>(
    `SELECT COALESCE(NULLIF(account.preferred_locale, ''), site.default_locale) AS locale
     FROM phis.sites site
     LEFT JOIN phis.user_accounts account ON account.id = $2
     WHERE site.id = $1`,
    [siteId, userId],
  );
  return rows[0]?.locale ?? null;
}
