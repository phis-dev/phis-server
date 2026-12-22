import "server-only";

import type { PoolClient } from "pg";

import {
  PHIS_ADDON_EVENTS,
  PHIS_DECLARABLE_THREAD_KINDS,
  PHIS_SITE_THREAD_KIND_FLAG_BY_DECLARATION,
  PhisResourceLinkFlag,
  PhisThreadFlag,
  PhisThreadKind,
  PhisThreadMessageFlag,
  PhisThreadParticipantFlag,
  PhisThreadReaderFlag,
  PhisThreadStatus,
  type PhisThreadDetail,
  type PhisThreadKindValue,
  type PhisThreadMessage,
  type PhisThreadMessageAsset,
  type PhisThreadMessageAuthor,
  type PhisThreadNotice,
  type PhisThreadParticipant,
  type PhisThreadStatusValue,
  type PhisThreadSummary,
} from "@phis/contracts/addon";
import { PhisSupportTicketTypeFlag } from "@phis/contracts/support";
import { PHIS_THREAD_LOCKED_ERROR_CODE } from "@phis/contracts/threads";
import type { PhisNoticeSeverityValue } from "@phis/contracts/notices";

import { userDisplayNameSql } from "@/db/user-profiles";
import { getPool, withTransaction } from "@/lib/db";
import { PhisMediaSpaceKind } from "@/db/media-spaces";
import { PhiMediaDeliveryPolicy } from "@phis/contracts/media";
import { PhiBaseRole } from "@phis/contracts/access";

import { enqueuePhisAddonThreadEventWithDb } from "@/db/addon-events";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";

import { PHIS_SITE_ACCESS } from "@/lib/addons/contract";
import { PHIS_USER_FIELD_BITS } from "@/lib/constants/users";
import { readPhisSiteAccessHolder } from "@/lib/addons/site-access";
import { resolvePhiLocaleCapability } from "@/lib/locale";
import { PhiGroupMembershipFlags, PhiSiteGroupFlags } from "@/lib/constants/site-groups";
import { readEffectiveGroupFlagsWithDb } from "@/db/site-groups";
import { phiEffectiveCoreRoleFlagsSql, phiSiteStaffCandidateIdsSql } from "@/db/ladder-grants.mts";
import {
  PHIS_THREAD_MESSAGE_MAX_ASSETS,
  PHIS_THREAD_MESSAGE_MAX_PAGE_SIZE,
  PHIS_THREAD_MESSAGE_PAGE_SIZE,
  PHIS_THREAD_MESSAGE_REF_EXPORTED,
  PHIS_THREAD_MESSAGE_REF_IMPORTED,
  PHIS_THREAD_PARTICIPANT_KIND_GROUP,
  PHIS_THREAD_PARTICIPANT_KIND_USER,
  PHIS_THREAD_AUTHOR_KIND_INTEGRATION,
  PHIS_THREAD_AUTHOR_KIND_SYSTEM,
  PHIS_THREAD_AUTHOR_KIND_USER,
  siteThreadKindFlagOf,
} from "@/lib/constants/threads";
import { PHIS_RESOURCE_LINK_THREAD_JOINS_SQL } from "@/db/resource-link-sql";
import { recordSupportTicketMessageWithDb } from "@/db/support-ticket-ladder";
import { PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import {
  readSupportTicketReach,
  supportQueueLevelSql,
  supportTicketReachSql,
  SUPPORT_WORKING_QUEUE_LEVEL,
} from "@/lib/support-reach";
import { PHI_NESTED_CONNECTION_KEY } from "@/db/site-group-nesting.mts";
import {
  mayReachPhisNotice,
  phisNoticeInboxCtesSql,
  phisNoticeInboxSql,
  phisNoticeReachSql,
  readPhisNoticeReaderLocale,
  type PhisNoticeMessageMeta,
} from "@/db/thread-notices";
import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import { phiEffectiveMembershipSql, readPhiMembershipProviderIds } from "@/lib/effective-membership";
import { listPhiCountingLadders } from "@/lib/addons/ladders";
import { escapePhisNoticeMarkdown, formatPhisNoticeForThread, translatePhisNoticeLines } from "@/lib/notices/render";
import { findPhisNoticeTopic, type PhisNoticeTopic } from "@/lib/notices/topics";
import { renderPhisNoticeEscalationLine } from "@/lib/notices/words";

type DbQueryable = Pick<PoolClient, "query">;

export class PhisThreadError extends Error {}

/**
 * A message refused because its thread is locked (`PhisThreadFlag.Locked`). Its own class so a Site route can
 * answer the stable refusal the contract names -- `409` with `code: PHIS_THREAD_LOCKED_ERROR_CODE` -- and every
 * other caller that only knows `PhisThreadError` reads it as before.
 */
export class PhisThreadLockedError extends PhisThreadError {
  readonly code = PHIS_THREAD_LOCKED_ERROR_CODE;

  constructor() {
    super("This thread is locked.");
  }
}

/**
 * Who is asking, in the only three shapes Core has to tell apart.
 *
 * A person is bounded by the threads they are in. An Add-on with no actor is bounded by what it owns
 * and what somebody linked it to. `system` is Core acting on its own behalf -- a maintenance task, a
 * migration -- and is never reachable from a request.
 */
export type ThreadReader =
  | { kind: "user"; userId: number }
  /**
   * `filesGranted`: the Add-on, with nobody acting, asks `name` in its manifest's `users.background`, so a
   * person's file is in its reach while the Site's grant (`addon_users_grants`) includes `name`. Set by
   * `threads:v1` for `get` and `reply` alone.
   */
  | { kind: "provider"; providerId: string; filesGranted?: boolean }
  | { kind: "system" };

export type ThreadListOptions = {
  page?: number;
  pageSize?: number;
  unreadOnly?: boolean;
  kind?: PhisThreadKindValue | null;
  status?: PhisThreadStatusValue | null;
  /**
   * Only the threads this other person takes part in too, directly or through a group, by the same rule the
   * reader is held to (Staff's customer file, `GET /api/site/members/{userId}/file`).
   */
  participantUserId?: number | null;
};

export type CreateThreadInput = {
  siteId: number;
  kind: PhisThreadKindValue;
  subject?: string | null;
  message: string;
  messageMarkdown?: string | null;
  /** What the opening message is written in. See `normalizeMessageSourceLang`. */
  messageSourceLang?: string | null;
  messageFlags?: number;
  messageMeta?: Record<string, unknown>;
  participantUserIds?: number[];
  participantGroupIds?: number[];
  requesterUserId?: number | null;
  /**
   * The requester has acknowledged that this conversation is mirrored outside.
   *
   * Recorded when the thread opens rather than asked for later: the acknowledgement belongs to the
   * moment the person wrote, and a ticket opened without it would have to have its requester chased
   * afterwards for consent they were never asked for.
   */
  requesterExternalConsent?: boolean;
  createdByUserId?: number | null;
  /**
   * Files to hang on the opening message.
   *
   * Each has to be the writer's own -- their User Space, or an Add-on's own Space -- because custody
   * follows the uploader. Who may read them is the message's answer and never the Space's.
   */
  assetIds?: readonly number[];
  /** The Add-on opening this thread as its own, where no person is behind it. */
  ownerProviderId?: string | null;
  externalRef?: string | null;
  /**
   * The Add-on writing for a person, under whose name `externalRef` is kept (see `AddThreadMessageInput`).
   */
  referenceProviderId?: string | null;
  externalAuthor?: { name: string; url?: string } | null;
};

export type AddThreadMessageInput = {
  siteId: number;
  threadId: number;
  reader: ThreadReader;
  message: string;
  messageMarkdown?: string | null;
  /** What this message is written in. See `normalizeMessageSourceLang`. */
  messageSourceLang?: string | null;
  messageFlags?: number;
  messageMeta?: Record<string, unknown>;
  externalRef?: string | null;
  /**
   * The Add-on writing for a person (`threads:v1` with an actor), under whose name `externalRef` is kept:
   * the message is the person's, the reference the Add-on's, so an event delivered twice finds the
   * first message and writes nothing (`thread_message_refs` flag 0, neither imported nor exported -- the
   * Add-on cannot amend a person's message). An integration writing as itself is its own reference holder.
   */
  referenceProviderId?: string | null;
  externalAuthor?: { name: string; url?: string } | null;
  /** Files to hang on this reply; the writer's own, as on `CreateThreadInput`. */
  assetIds?: readonly number[];
};

export type AddThreadParticipantsInput = {
  siteId: number;
  threadId: number;
  reader: ThreadReader;
  participantUserIds?: number[];
  participantGroupIds?: number[];
};

type ThreadRow = {
  id: number;
  site_id: number;
  kind: number;
  status: number;
  subject: string | null;
  flags: number;
  owner_provider_id: string | null;
  created_by_user_id: number | null;
  last_message_id: number | null;
  last_message_created_at: string | null;
  last_read_message_id: number | null;
  created_at: string;
  updated_at: string;
  total_count?: number;
  /** The notice this thread carries, from `thread_notices`; null for every kind but `Notice`. */
  notice_provider_id: string | null;
  notice_topic: string | null;
  notice_key: string | null;
  notice_severity: number | null;
  notice_flags: number | null;
  notice_occurrences: number | null;
  notice_params: Record<string, string> | null;
  notice_first_raised_at: string | Date | null;
  notice_last_raised_at: string | Date | null;
  notice_resolved_at: string | Date | null;
};

type ThreadMessageRow = {
  id: number;
  author_kind: number;
  author_user_id: number | null;
  author_provider_id: string | null;
  author_display_name: string | null;
  author_company_name: string | null;
  body_text: string;
  body_markdown: string | null;
  source_lang: string | null;
  flags: number;
  meta: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
};

type ThreadParticipantRow = {
  participant_kind: number;
  user_id: number | null;
  user_display_name: string | null;
  user_company_name: string | null;
  group_id: number | null;
  group_name: string | null;
  flags: number;
};

/**
 * Whether a thread of this kind is offered on this Site at all.
 *
 * Availability is the union of what the Site's active Modules declare, materialized into
 * `site_thread_config` the way declared Media Space kinds are. A Site that declares nothing offers
 * nothing: the absent row answers `0`, which hides threads rather than deleting them, and they return
 * with the Module that declared their kind.
 *
 * A person's file (`PhisThreadKind.File`) is no Module's to declare and has no Site flag: it is Core's
 * record of the person, there on every Site, so it is always offered. So is a notice
 * (`PhisThreadKind.Notice`): Core and Add-ons tell staff through it whatever Modules the Site runs.
 */
const SITE_KIND_AVAILABLE_SQL = `
  (t.kind IN (${PhisThreadKind.File}, ${PhisThreadKind.Notice}) OR (COALESCE((
    SELECT config.flags
    FROM phis.site_thread_config config
    WHERE config.site_id = t.site_id
  ), 0) & CASE t.kind
    ${[PhisThreadKind.Direct, PhisThreadKind.Group, PhisThreadKind.CrossGroup, PhisThreadKind.Support]
      .map((kind) => `WHEN ${kind} THEN ${siteThreadKindFlagOf(kind)}`)
      .join("\n    ")}
    ELSE 0
  END) <> 0)`;

/**
 * Whether one person may see one thread.
 *
 * Participation is what grants it, and a group participates as a group: its members are resolved here,
 * so somebody who joined after the thread was opened is in the conversation and somebody who left is
 * not. A retired group grants nothing, and neither does an assertion that has expired -- the same rule
 * the group claims follow, applied in the one place threads ask the question.
 *
 * Opening a thread is not on this list. Whoever opens one is written in as a participant, so "the
 * creator can always see it" needs no second clause -- and a creator who was later removed is out,
 * which a clause on `created_by_user_id` would have quietly prevented.
 */
const USER_MAY_SEE_SQL = (viewerParam: string, providersParam: string) => `
  EXISTS (
    SELECT 1
    FROM phis.thread_participants participant
    WHERE participant.thread_id = t.id
      AND (participant.flags & ${PhisThreadParticipantFlag.Left}) = 0
      AND (
        participant.user_id = ${viewerParam}
        OR EXISTS (
          SELECT 1
          FROM phis.site_group_members member
          JOIN phis.site_groups grp
            ON grp.id = member.group_id
          WHERE member.group_id = participant.group_id
            AND member.user_id = ${viewerParam}
            AND member.site_id = t.site_id
            AND ${phiEffectiveMembershipSql("member", "grp", providersParam)}
        )
      )
  )`;

/**
 * Whether an Add-on with nobody behind it may reach one thread.
 *
 * Two ways in and no third: it opened the thread itself, or a person who could see the thread linked it
 * to something of this Add-on's and marked that link synced. The link is the consent, which is why
 * removing it ends the reach.
 */
const PROVIDER_MAY_SEE_SQL = (providerParam: string) => `
  (
    t.owner_provider_id = ${providerParam}
    OR EXISTS (
      SELECT 1
      FROM phis.resource_links link
      ${PHIS_RESOURCE_LINK_THREAD_JOINS_SQL}
      WHERE link.provider_id = ${providerParam}
        AND link.site_id = t.site_id
        AND (link.flags & ${PhisResourceLinkFlag.Synced}) <> 0
        AND (
          link.thread_id = t.id
          OR ticket.thread_id = t.id
          OR task_ticket.thread_id = t.id
        )
    )
  )`;

/**
 * Whether one person may reach one thread by its id: participation as above, and for a person's file
 * (`PhisThreadKind.File`), which has no participants, anybody but the person it is about. A notice
 * (`PhisThreadKind.Notice`) has none either: whoever holds its audience reaches it, and always the Admin
 * (`phisNoticeReachSql`); whether its ladder counts on the Site `readThreadRow` asks for the one row.
 *
 * That is only half of the file's rule. Who reads a file is Staff holding the Site access `support` or
 * `accounting`, which the authorization evaluator decides and SQL cannot ask; `readThreadRow` asks it for
 * the one row that is a file, so no other thread costs the read. The other half is here because it is a
 * fact of the row: the person is never shown their own file, whatever role they hold.
 */
const USER_MAY_REACH_SQL = (viewerParam: string, providersParam: string) => `
  (CASE WHEN t.kind = ${PhisThreadKind.File}
    THEN NOT EXISTS (
      SELECT 1 FROM phis.thread_files own WHERE own.thread_id = t.id AND own.user_id = ${viewerParam}
    )
    WHEN t.kind = ${PhisThreadKind.Notice} THEN ${phisNoticeReachSql("t", viewerParam)}
    ELSE ${USER_MAY_SEE_SQL(viewerParam, providersParam)}
  END)`;

/**
 * Whether a thread is in one person's inbox: participation, and for a notice being addressed by it -- its
 * audience, or the Admins where nobody holds it (`phisNoticeInboxSql`, over the CTEs of
 * `phisNoticeInboxCtesSql` and the `thread_notice` join). A file is in nobody's.
 */
const USER_INBOX_SQL = (viewerParam: string, countingParam: string, providersParam: string) => `
  (CASE WHEN t.kind = ${PhisThreadKind.Notice}
    THEN ${phisNoticeInboxSql("thread_notice", countingParam)}
    ELSE ${USER_MAY_SEE_SQL(viewerParam, providersParam)}
  END)`;

function readerPredicate(reader: ThreadReader, param: string, providersParam: string) {
  if (reader.kind === "system") {
    return "TRUE";
  }
  if (reader.kind === "user") {
    return USER_MAY_REACH_SQL(param, providersParam);
  }
  /*
   * A notice is out of every Add-on's reach, its sender's included (`threads:v1` never reaches one).
   * A file is out of an actorless Add-on's reach, owned or linked alike: no link a person writes opens one.
   * It is reached only by an Add-on to which the Site granted `name` in the background (`users:v1`,
   * `threads:v1` `fileOf`), for `get` and `reply`, and only while the grant stands.
   */
  if (reader.filesGranted) {
    return `(CASE WHEN t.kind = ${PhisThreadKind.File}
      THEN EXISTS (
        SELECT 1 FROM phis.thread_files granted_file
        JOIN phis.addon_users_grants grant_row
          ON grant_row.site_id = granted_file.site_id AND grant_row.addon_id = ${param}
         AND (grant_row.fields & ${PHIS_USER_FIELD_BITS.name}) <> 0
        WHERE granted_file.thread_id = t.id
      )
      WHEN t.kind = ${PhisThreadKind.Notice} THEN FALSE
      ELSE ${PROVIDER_MAY_SEE_SQL(param)}
    END)`;
  }
  return `(t.kind NOT IN (${PhisThreadKind.File}, ${PhisThreadKind.Notice}) AND ${PROVIDER_MAY_SEE_SQL(param)})`;
}

/**
 * Whether this person keeps the Site's files: Staff holding the Site access `support` or `accounting`
 * (an Admin, a Maintainer, a Supporter or an Accountant), asked of the evaluator every Site access is.
 */
async function readerKeepsFiles(siteId: number, userId: number) {
  const holds = await readPhisSiteAccessHolder(siteId, userId);
  return holds(PHIS_SITE_ACCESS.support) || holds(PHIS_SITE_ACCESS.accounting);
}

function readerParamValue(reader: ThreadReader) {
  if (reader.kind === "user") return reader.userId;
  if (reader.kind === "provider") return reader.providerId;
  return null;
}

/**
 * Whether this reader is Staff, which is what `Internal` messages are withheld from.
 *
 * Any Core role makes somebody Staff, `Staff` itself included, and an Add-on's roles make nobody. A
 * reader that is not a person is not Staff either: an integration mirrors a conversation outwards, and
 * a note written past the customer is the one thing that must not go.
 */
export async function readCoreRoleFlags(db: DbQueryable, siteId: number, userId: number) {
  // Their own Core roles and their Teams' (`phiEffectiveCoreRoleFlagsSql`).
  const { rows } = await db.query<{ role_flags: number }>(
    `SELECT ${phiEffectiveCoreRoleFlagsSql("$1", "$2")}::int AS role_flags`,
    [siteId, userId],
  );
  return rows[0]?.role_flags ?? 0;
}

async function readerIsStaff(db: DbQueryable, siteId: number, reader: ThreadReader) {
  if (reader.kind === "system") return true;
  if (reader.kind !== "user") return false;
  // Any Core role at all, which `Staff` is one of: the bit exists for somebody who holds none of the
  // others, not as a second question to ask after them.
  return (await readCoreRoleFlags(db, siteId, reader.userId)) !== 0;
}

/**
 * Whether these people can be reached by this person, as design/THREADS.md settles it: every one of
 * them is Staff, and each shares a live group with the actor -- unless the actor is Admin or
 * Maintainer, whose reach is every Staff member. Nothing here opens a thread to anybody; it is the
 * question the candidates route answers, asked again where the answer is acted on, because a list is
 * a courtesy and the route that holds people to it is this one.
 */
async function assertUsersReachable(
  db: DbQueryable,
  siteId: number,
  actorId: number,
  userIds: number[],
  reachesAllStaff: boolean,
) {
  if (userIds.length === 0) return;
  const { rows: staff } = await db.query<{ user_id: number }>(
    `SELECT membership.user_id
     FROM phis.user_site_memberships membership
     WHERE membership.site_id = $1 AND membership.user_id = ANY($2::int[])
       AND ${phiEffectiveCoreRoleFlagsSql("membership.site_id", "membership.user_id")} <> 0`,
    [siteId, userIds],
  );
  if (staff.length !== userIds.length) {
    throw new PhisThreadError("Only Staff can be brought into a thread.");
  }
  if (reachesAllStaff) return;
  const { rows: shared } = await db.query<{ user_id: number }>(
    `SELECT DISTINCT theirs.user_id
     FROM phis.site_group_members mine
     JOIN phis.site_group_members theirs
       ON theirs.group_id = mine.group_id
      AND theirs.site_id = mine.site_id
     JOIN phis.site_groups grp
       ON grp.id = mine.group_id
      AND grp.retired_at IS NULL
     WHERE mine.site_id = $1
       AND mine.user_id = $2
       AND theirs.user_id = ANY($3::int[])
       -- Sharing a group means being in it directly on both sides: an edge grants reach, not acquaintance.
       AND mine.source_connection_key <> '${PHI_NESTED_CONNECTION_KEY}'
       AND theirs.source_connection_key <> '${PHI_NESTED_CONNECTION_KEY}'
       AND (mine.valid_until IS NULL OR mine.valid_until > NOW())
       AND (theirs.valid_until IS NULL OR theirs.valid_until > NOW())`,
    [siteId, actorId, userIds],
  );
  if (shared.length !== userIds.length) {
    throw new PhisThreadError("You share no group with one or more of these people.");
  }
}

/** A group's own flags beside the actor's level in it, for every group named at once. */
async function readGroupStanding(db: DbQueryable, siteId: number, actorId: number, groupIds: number[]) {
  if (groupIds.length === 0) return new Map<number, { flags: number; level: number }>();
  const { rows } = await db.query<{ id: number; provider_id: string; key: string; flags: number }>(
    `SELECT id, provider_id, key, flags
     FROM phis.site_groups
     WHERE site_id = $1 AND id = ANY($2::int[]) AND retired_at IS NULL`,
    [siteId, groupIds],
  );
  const claims = await readEffectiveGroupFlagsWithDb(db, siteId, actorId);
  return new Map(rows.map((row) => [
    row.id,
    {
      flags: row.flags,
      level: claims.find((claim) => claim.providerId === row.provider_id && claim.key === row.key)?.flags ?? 0,
    },
  ]));
}

/**
 * What a person may open, kind by kind, as design/THREADS.md §3 settles it.
 *
 * Nothing of this was ever asked before: any signed-in member could open a Support thread naming any
 * group and any person, skipping the ticket, the allowance and the rule that a group holds threads only
 * where its flag says so -- and every member of the group named then saw the conversation. The group
 * flags were written by the administration route and read by nobody.
 *
 * Only a person's opening is judged here. A ticket opens its Support thread through the ticket path,
 * where the queue's group is the participant and the requester is anybody; an Add-on acting as itself
 * owns what it opens. An Add-on acting for a person is that person and is held to the same answer.
 *
 * The opener is left out of `userIds`: they are in the thread whatever else is true of them.
 */
async function assertPersonMayOpen(
  db: DbQueryable,
  siteId: number,
  openerId: number,
  kind: PhisThreadKindValue,
  userIds: number[],
  groupIds: number[],
) {
  const roleFlags = await readCoreRoleFlags(db, siteId, openerId);
  const reachesAllStaff = (roleFlags & (PhiBaseRole.Admin | PhiBaseRole.Maintainer)) !== 0;

  if (kind === PhisThreadKind.Support) {
    throw new PhisThreadError("A Support thread opens with its ticket, not on its own.");
  }
  if (kind === PhisThreadKind.Direct) {
    if (roleFlags === 0) {
      throw new PhisThreadError("Only Staff may open a Direct thread.");
    }
    if (groupIds.length > 0) {
      throw new PhisThreadError("A Direct thread is between people; a group holds a Group thread.");
    }
    await assertUsersReachable(db, siteId, openerId, userIds, reachesAllStaff);
    return;
  }
  if (userIds.length > 0) {
    throw new PhisThreadError("A thread of a group has the group's members as participants and nobody else.");
  }
  const standing = await readGroupStanding(db, siteId, openerId, groupIds);
  if (kind === PhisThreadKind.Group) {
    if (groupIds.length !== 1 || !standing.has(groupIds[0]!)) {
      throw new PhisThreadError("A Group thread is inside exactly one group.");
    }
    const group = standing.get(groupIds[0]!)!;
    if ((group.flags & PhiSiteGroupFlags.Threads) === 0) {
      throw new PhisThreadError("This group does not hold threads.");
    }
    if (!reachesAllStaff && (group.level & PhiGroupMembershipFlags.Author) !== PhiGroupMembershipFlags.Author) {
      throw new PhisThreadError("Opening a group's thread takes the Author level in it.");
    }
    return;
  }
  // CrossGroup: every group named may address and be addressed, and the opener speaks for one of them.
  if (groupIds.length < 2 || groupIds.some((groupId) => !standing.has(groupId))) {
    throw new PhisThreadError("A thread between groups names at least two of them.");
  }
  for (const group of standing.values()) {
    if ((group.flags & PhiSiteGroupFlags.CrossGroupThreads) === 0) {
      throw new PhisThreadError("One or more of these groups may not address other groups.");
    }
  }
  const authorSomewhere = [...standing.values()]
    .some((group) => (group.level & PhiGroupMembershipFlags.Author) === PhiGroupMembershipFlags.Author);
  if (!reachesAllStaff && !authorSomewhere) {
    throw new PhisThreadError("Opening a thread between groups takes the Author level in one of them.");
  }
}

/**
 * Whom a participant may bring in, by the kind of thread they are in.
 *
 * People join a Direct or Support thread, and only people this person could reach on their own. A
 * Group thread's participants are its group, so nothing is added to it; a thread between groups takes
 * another group that may be addressed. Moving a Support thread to another queue is the ticket's own
 * write and not an addition here.
 */
async function assertPersonMayAdd(
  db: DbQueryable,
  siteId: number,
  actorId: number,
  kind: number,
  userIds: number[],
  groupIds: number[],
) {
  if (kind === PhisThreadKind.Group) {
    throw new PhisThreadError("A Group thread's participants are its group; join the group instead.");
  }
  if (kind === PhisThreadKind.CrossGroup) {
    if (userIds.length > 0) {
      throw new PhisThreadError("A thread between groups takes groups, not people.");
    }
    const standing = await readGroupStanding(db, siteId, actorId, groupIds);
    if (groupIds.some((groupId) => !standing.has(groupId))) {
      throw new PhisThreadError("One or more thread participant groups are invalid for this Site.");
    }
    for (const group of standing.values()) {
      if ((group.flags & PhiSiteGroupFlags.CrossGroupThreads) === 0) {
        throw new PhisThreadError("One or more of these groups may not be addressed by other groups.");
      }
    }
    return;
  }
  if (groupIds.length > 0) {
    throw new PhisThreadError(
      kind === PhisThreadKind.Support
        ? "A Support thread changes its queue through the ticket, not by adding a group."
        : "A Direct thread is between people; a group holds a Group thread.",
    );
  }
  const roleFlags = await readCoreRoleFlags(db, siteId, actorId);
  const reachesAllStaff = (roleFlags & (PhiBaseRole.Admin | PhiBaseRole.Maintainer)) !== 0;
  await assertUsersReachable(db, siteId, actorId, userIds, reachesAllStaff);
}

function noticeInstant(value: string | Date | null) {
  return value === null ? null : (value instanceof Date ? value : new Date(value)).toISOString();
}

/** The notice a thread carries (`PhisThreadSummary.notice`), present exactly for kind `Notice`. */
function projectThreadNotice(row: ThreadRow): PhisThreadNotice | undefined {
  if (row.kind !== PhisThreadKind.Notice || row.notice_provider_id === null) return undefined;
  return {
    providerId: row.notice_provider_id,
    topic: row.notice_topic ?? "",
    key: row.notice_key ? row.notice_key : null,
    severity: (row.notice_severity ?? 0) as PhisThreadNotice["severity"],
    flags: row.notice_flags ?? 0,
    occurrences: row.notice_occurrences ?? 0,
    firstRaisedAt: noticeInstant(row.notice_first_raised_at)!,
    lastRaisedAt: noticeInstant(row.notice_last_raised_at)!,
    resolvedAt: noticeInstant(row.notice_resolved_at),
  };
}

function projectThread(row: ThreadRow): PhisThreadSummary {
  const notice = projectThreadNotice(row);
  return {
    id: row.id,
    kind: row.kind as PhisThreadKindValue,
    status: row.status as PhisThreadStatusValue,
    flags: row.flags,
    subject: row.subject,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    latestMessageAt: row.last_message_created_at,
    readerFlags:
      row.last_message_id != null && row.last_message_id > (row.last_read_message_id ?? 0) ? PhisThreadReaderFlag.Unread : 0,
    ...(notice ? { notice } : {}),
  };
}

/** The ladders that count on a Site now (`listPhiCountingLadders`), which a notice's audience stands on. */
async function readCountingLadderKeys(siteId: number) {
  return [...listPhiCountingLadders(await readAvailablePhisProviderIds(siteId)).keys()];
}

/**
 * Notice threads in the reader's language (their account's, else the Site's default): the subject rendered
 * from the topic with the values of the latest raise, and the messages a raise or a resolve wrote rendered
 * again from `meta.notice` with the values of that raise. Each topic's lines are translated once per call
 * however many rows carry it, and nothing is asked where no row is a notice. A topic its sender no longer
 * declares keeps what was written when it was raised; staff replies are as they wrote them.
 */
async function renderNoticeTexts(
  db: DbQueryable,
  input: { siteId: number; userId: number; threads: ThreadRow[]; messages?: ThreadMessageRow[] },
) {
  const threads = input.threads.filter((row) => row.kind === PhisThreadKind.Notice && row.notice_provider_id !== null);
  if (threads.length === 0) return;
  const locale = await readPhisNoticeReaderLocale(db, input.siteId, input.userId);
  const translated = new Map<string, ReturnType<typeof translatePhisNoticeLines>>();
  const linesOf = (topic: PhisNoticeTopic, part: "subject" | "lines" | "resolved") => {
    const key = `${topic.providerId} ${topic.name} ${part}`;
    let lines = translated.get(key);
    if (!lines) {
      lines = translatePhisNoticeLines(topic, part, locale);
      translated.set(key, lines);
    }
    return lines;
  };
  const escalations = new Map<number, Promise<string>>();
  const escalationLineOf = (severity: PhisNoticeSeverityValue) => {
    let line = escalations.get(severity);
    if (!line) {
      line = renderPhisNoticeEscalationLine(severity, locale);
      escalations.set(severity, line);
    }
    return line;
  };
  await Promise.all(threads.map(async (row) => {
    const topic = findPhisNoticeTopic(row.notice_provider_id!, row.notice_topic ?? "");
    if (topic) row.subject = formatPhisNoticeForThread(topic, await linesOf(topic, "subject"), row.notice_params ?? {}).text;
  }));
  const providerId = threads[0]!.notice_provider_id!;
  await Promise.all((input.messages ?? []).map(async (row) => {
    const meta = (row.meta as { notice?: PhisNoticeMessageMeta } | null)?.notice;
    const topic = meta ? findPhisNoticeTopic(providerId, meta.topic) : null;
    if (!meta || !topic) return;
    const rendered = formatPhisNoticeForThread(topic, await linesOf(topic, meta.event === "resolved" ? "resolved" : "lines"), meta.params ?? {});
    if (meta.event === "escalated" && meta.severity !== undefined) {
      // Core's line first, in the reader's language, as the escalation wrote it.
      const line = await escalationLineOf(meta.severity);
      row.body_text = `${line}\n\n${rendered.text}`;
      row.body_markdown = `${escapePhisNoticeMarkdown(line)}\n\n${rendered.markdown}`;
    } else {
      row.body_text = rendered.text;
      row.body_markdown = rendered.markdown;
    }
    row.source_lang = locale ?? row.source_lang;
  }));
}

function projectAuthor(row: ThreadMessageRow): PhisThreadMessageAuthor {
  if (row.author_kind === PHIS_THREAD_AUTHOR_KIND_INTEGRATION) {
    const meta = row.meta ?? {};
    const name = typeof meta.externalAuthorName === "string" ? meta.externalAuthorName : null;
    const url = typeof meta.externalAuthorUrl === "string" ? meta.externalAuthorUrl : null;
    return {
      kind: "integration",
      providerId: row.author_provider_id ?? "",
      externalName: name,
      externalUrl: url,
    };
  }

  if (row.author_kind === PHIS_THREAD_AUTHOR_KIND_USER) {
    return {
      kind: "user",
      user: {
        userId: row.author_user_id ?? 0,
        displayName: row.author_display_name,
        companyName: row.author_company_name,
      },
    };
  }

  return { kind: "system" };
}

/**
 * Projects one message for one reader.
 *
 * `Confidential` is where a message may go rather than who may read it, so the text is withheld from
 * everything that is not a person on this Site -- an Add-on included, whatever its actor could read --
 * while the flag itself is handed over, so an interface can say why there is nothing to show.
 */
function projectMessage(
  row: ThreadMessageRow,
  reader: ThreadReader,
  assets: PhisThreadMessageAsset[] = [],
  mayLeave: (row: ThreadMessageRow) => boolean = () => true,
): PhisThreadMessage {
  const withheld =
    (row.flags & PhisThreadMessageFlag.Redacted) !== 0
    || (reader.kind === "provider" && !mayLeave(row))
    || ((row.flags & PhisThreadMessageFlag.Confidential) !== 0 && reader.kind === "provider");

  return {
    id: row.id,
    author: projectAuthor(row),
    bodyText: withheld ? null : row.body_text,
    bodyMarkdown: withheld ? null : row.body_markdown,
    // Withheld with the text, for the reason the files are. What a withdrawn message was written in is
    // still something about the message nobody may read any more.
    sourceLang: withheld ? null : row.source_lang,
    flags: row.flags,
    // Withheld with the text it belonged to. A redacted message kept its files listed would say what
    // was taken away, and a confidential one would hand an Add-on the thing the flag exists to stop.
    assets: withheld ? [] : assets,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * What hangs on a window of messages, read in one query and handed back per message.
 *
 * It is read for the messages that survived the window's own filtering and never for a message id a
 * caller supplied, which is what keeps the audience the message's: a reader who is not shown an
 * `Internal` note is not shown its files either, without a second rule saying so.
 */
async function readMessageAssets(
  db: DbQueryable,
  threadId: number,
  messageIds: readonly number[],
): Promise<Map<number, PhisThreadMessageAsset[]>> {
  const byMessage = new Map<number, PhisThreadMessageAsset[]>();
  if (messageIds.length === 0) {
    return byMessage;
  }
  const { rows } = await db.query<{
    message_id: number;
    asset_id: number;
    original_name: string;
    content_type: string;
    bytes: string | number | null;
    flags: number;
  }>(
    `SELECT link.message_id,
            link.asset_id,
            asset.original_name,
            asset.content_type,
            asset.bytes,
            link.flags
     FROM phis.thread_message_assets link
     JOIN phis.media_assets asset ON asset.id = link.asset_id
     WHERE link.message_id = ANY($1::int[])
     ORDER BY link.message_id ASC, link.sort_order ASC, link.asset_id ASC`,
    [messageIds],
  );
  for (const row of rows) {
    const list = byMessage.get(row.message_id) ?? [];
    list.push({
      assetId: row.asset_id,
      fileName: row.original_name,
      contentType: row.content_type,
      byteSize: Number(row.bytes ?? 0),
      flags: row.flags,
      href: `/api/site/threads/${threadId}/messages/${row.message_id}/assets/${row.asset_id}`,
    });
    byMessage.set(row.message_id, list);
  }
  return byMessage;
}

function projectParticipant(row: ThreadParticipantRow): PhisThreadParticipant {
  if (row.participant_kind === PHIS_THREAD_PARTICIPANT_KIND_GROUP) {
    return {
      kind: "group",
      groupId: row.group_id ?? 0,
      name: row.group_name ?? "",
      flags: row.flags,
    };
  }

  return {
    kind: "user",
    user: {
      userId: row.user_id ?? 0,
      displayName: row.user_display_name,
      companyName: row.user_company_name,
    },
    flags: row.flags,
  };
}

/**
 * The newest message a reader is shown a thread by: every message for Staff, and the newest one without
 * `Internal` for everyone else, who would otherwise see a thread change by a note they cannot open.
 */
function latestMessagePointer(isStaff: boolean) {
  return isStaff ? "t.last_message_id" : "t.last_public_message_id";
}

function threadColumns(isStaff: boolean) {
  return `
  t.id,
  t.site_id,
  t.kind,
  t.status,
  t.subject,
  t.flags,
  t.owner_provider_id,
  t.created_by_user_id,
  ${latestMessagePointer(isStaff)} AS last_message_id,
  latest.created_at AS last_message_created_at,
  t.created_at,
  t.updated_at,
  thread_notice.provider_id AS notice_provider_id,
  thread_notice.topic AS notice_topic,
  thread_notice.topic_key AS notice_key,
  thread_notice.severity AS notice_severity,
  thread_notice.flags AS notice_flags,
  thread_notice.occurrences AS notice_occurrences,
  thread_notice.params AS notice_params,
  thread_notice.first_raised_at AS notice_first_raised_at,
  thread_notice.last_raised_at AS notice_last_raised_at,
  thread_notice.resolved_at AS notice_resolved_at`;
}

/** What `threadColumns` reads a notice from; every query selecting them joins it. */
const THREAD_NOTICE_JOIN = `LEFT JOIN phis.thread_notices thread_notice ON thread_notice.thread_id = t.id`;

function normalizeUniqueIds(values: readonly number[] | undefined) {
  return [...new Set((values ?? []).filter((value) => Number.isSafeInteger(value) && value > 0))];
}

/**
 * The threads a reader may see, newest activity first.
 *
 * Only a person has an inbox. An Add-on's reach is made of ownership and links, which answers "may I
 * touch this one" and never "what is there" -- so a listing for a provider would have to invent an
 * order over a Site's conversations, which is the walk the capability exists to prevent.
 */
export async function listThreadsForUser(
  siteId: number,
  userId: number,
  options: ThreadListOptions = {},
) {
  const pool = getPool();
  // One read of what is available serves both: the groups that count and the ladders notices stand on.
  const providers = await readPhiMembershipProviderIds(siteId);
  const params: unknown[] = [siteId, userId, [...listPhiCountingLadders(new Set(providers)).keys()], providers];
  const conditions = [
    "t.site_id = $1",
    SITE_KIND_AVAILABLE_SQL,
    USER_INBOX_SQL("$2", "$3", "$4"),
    // A file has no participants and is listed in nobody's inbox; Staff reach it by its id.
    `t.kind <> ${PhisThreadKind.File}`,
  ];

  if (options.kind != null) {
    params.push(options.kind);
    conditions.push(`t.kind = $${params.length}`);
  }
  if (options.status != null) {
    params.push(options.status);
    conditions.push(`t.status = $${params.length}`);
  }
  if (options.participantUserId != null) {
    params.push(options.participantUserId);
    conditions.push(USER_MAY_SEE_SQL(`$${params.length}`, "$4"));
  }

  const pageSize = Math.max(1, Math.min(200, Math.trunc(options.pageSize ?? 25) || 25));
  const page = Math.max(1, Math.trunc(options.page ?? 1) || 1);
  params.push(pageSize, (page - 1) * pageSize);

  const isStaff = await readerIsStaff(pool, siteId, { kind: "user", userId });
  const pointer = latestMessagePointer(isStaff);
  const unreadCondition = options.unreadOnly
    ? `AND ${pointer} IS NOT NULL
       AND ${pointer} > COALESCE(reads.last_read_message_id, 0)`
    : "";

  /*
   * Unread among everything the listing matches, not only the page shown: what its footer says. The match
   * reads only what it filters on, once per thread; the reader's standing and which notice audiences have a
   * holder are read once for the whole listing (`phisNoticeInboxCtesSql`); the columns are read for the page.
   */
  // Only threads the reader could be in are examined: their own, their groups' and the Site's notices.
  const { rows: found } = await pool.query<ThreadRow & { unread_count: number | string }>(
    `WITH ${phisNoticeInboxCtesSql("$1", "$2", "$3")},
     candidates AS (
       SELECT participant.thread_id AS id
       FROM phis.thread_participants participant
       WHERE participant.user_id = $2
       UNION
       SELECT participant.thread_id
       FROM phis.site_group_members member
       JOIN phis.thread_participants participant ON participant.group_id = member.group_id
       WHERE member.site_id = $1 AND member.user_id = $2
       UNION
       SELECT notice.id
       FROM phis.threads notice
       WHERE notice.site_id = $1 AND notice.kind = ${PhisThreadKind.Notice}
     ),
     matching AS MATERIALIZED (
       SELECT t.id, t.updated_at,
              (${pointer} IS NOT NULL AND ${pointer} > COALESCE(reads.last_read_message_id, 0)) AS unread
       FROM candidates
       JOIN phis.threads t ON t.id = candidates.id
       LEFT JOIN phis.thread_reads reads
         ON reads.thread_id = t.id
        AND reads.user_id = $2
       ${THREAD_NOTICE_JOIN}
       WHERE ${conditions.join("\n         AND ")}
         ${unreadCondition}
     ),
     page AS (
       SELECT matching.id FROM matching
       ORDER BY matching.updated_at DESC, matching.id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}
     )
     SELECT ${threadColumns(isStaff)},
            reads.last_read_message_id,
            counts.total_count,
            counts.unread_count
     FROM (
       SELECT COUNT(*) AS total_count, COUNT(*) FILTER (WHERE matching.unread) AS unread_count FROM matching
     ) AS counts
     -- The counts answer for a page past the end too, as one row without a thread.
     LEFT JOIN page ON TRUE
     LEFT JOIN phis.threads t ON t.id = page.id
     LEFT JOIN phis.thread_messages latest
       ON latest.id = ${pointer}
     LEFT JOIN phis.thread_reads reads
       ON reads.thread_id = t.id
      AND reads.user_id = $2
     ${THREAD_NOTICE_JOIN}
     ORDER BY t.updated_at DESC, t.id DESC`,
    params,
  );

  const rows = found.filter((row) => row.id != null);
  await renderNoticeTexts(pool, { siteId, userId, threads: rows });
  return {
    rows: rows.map(projectThread),
    total: Number(found[0]?.total_count ?? 0),
    unread: Number(found[0]?.unread_count ?? 0),
    page,
    pageSize,
  };
}

/** `db` where it is a transaction's client, whose reads must run on it rather than on a second connection. */
function transactionClient(db: DbQueryable) {
  return db === getPool() ? undefined : db;
}

/**
 * The ticket reach a person brings to a Support thread, or null where they work no tickets: Support access
 * (Supporter, Maintainer, Admin) is what lets anybody in, the reach rule says which tickets then.
 */
async function readSupportThreadReach(db: DbQueryable, siteId: number, userId: number) {
  const holds = await readPhisSiteAccessHolder(siteId, userId, transactionClient(db));
  if (!holds(PHIS_SITE_ACCESS.support)) return null;
  const flags = await readCoreRoleFlags(db, siteId, userId);
  return readSupportTicketReach({
    session: { userId },
    siteRole: { roleClaims: [{ providerId: PHI_CORE_ROLE_PROVIDER_ID, flags }] },
  });
}

async function readThreadRow(
  db: DbQueryable,
  siteId: number,
  reader: ThreadReader,
  threadId: number,
  /** Whether the reader is staff, where the caller has already asked; asked here otherwise. */
  knownStaff?: boolean,
) {
  const params: unknown[] = [siteId, threadId];
  const readerValue = readerParamValue(reader);
  let readerParam = "$0";
  if (readerValue != null) {
    params.push(readerValue);
    readerParam = `$${params.length}`;
  }
  const viewerUserId = reader.kind === "user" ? reader.userId : null;
  params.push(viewerUserId);
  const readsParam = `$${params.length}`;
  const isStaff = knownStaff ?? await readerIsStaff(db, siteId, reader);
  let providersParam = "$0";
  if (reader.kind === "user") {
    params.push(await readPhiMembershipProviderIds(siteId, transactionClient(db)));
    providersParam = `$${params.length}`;
  }

  const select = (predicate: string) => db.query<ThreadRow>(
    `SELECT ${threadColumns(isStaff)},
            reads.last_read_message_id
     FROM phis.threads t
     LEFT JOIN phis.thread_messages latest
       ON latest.id = ${latestMessagePointer(isStaff)}
     LEFT JOIN phis.thread_reads reads
       ON reads.thread_id = t.id
      AND reads.user_id = ${readsParam}
     ${THREAD_NOTICE_JOIN}
     WHERE t.site_id = $1
       AND t.id = $2
       AND ${SITE_KIND_AVAILABLE_SQL}
       AND ${predicate}`,
    params,
  );

  let { rows } = await select(readerPredicate(reader, readerParam, providersParam));
  /*
   * A Support thread is also reached by whoever reaches its ticket (`lib/support-reach.ts`): an Admin sees
   * every queue's tickets and so their conversations, without sitting in the queue's group. Asked only
   * where participation found nothing, so no thread a person is in pays for it, and only for a Support
   * thread -- the one kind a ticket stands behind. The ticket's own reach rule is reused as SQL.
   */
  if (rows.length === 0 && reader.kind === "user") {
    const reach = await readSupportThreadReach(db, siteId, reader.userId);
    if (reach) {
      const reachSql = supportTicketReachSql("reach_ticket", readerParam, reach, providersParam);
      ({ rows } = await select(`(t.kind = ${PhisThreadKind.Support} AND EXISTS (
        SELECT 1 FROM phis.support_tickets reach_ticket
        WHERE reach_ticket.thread_id = t.id
          AND reach_ticket.site_id = t.site_id
          AND ${readerParam}::int IS NOT NULL
          AND ${providersParam}::text[] IS NOT NULL
          ${reachSql ? `AND ${reachSql}` : ""}
      ))`));
    }
  }

  const row = rows[0] ?? null;
  if (row && row.kind === PhisThreadKind.File && reader.kind === "user" && !await readerKeepsFiles(siteId, reader.userId)) {
    return null;
  }
  // A notice's audience counts only on a ladder that counts on the Site; asked for the one row that is a notice.
  if (row && row.kind === PhisThreadKind.Notice && reader.kind === "user" && !await mayReachPhisNotice(db, {
    threadId: row.id, userId: reader.userId, counting: await readCountingLadderKeys(siteId),
  })) {
    return null;
  }
  return row;
}

async function readParticipants(db: DbQueryable, threadId: number) {
  const { rows } = await db.query<ThreadParticipantRow>(
    `SELECT participant.participant_kind,
            participant.user_id,
            participant.group_id,
            participant.flags,
            ${userDisplayNameSql("profile")} AS user_display_name,
            profile.company_name AS user_company_name,
            grp.name AS group_name
     FROM phis.thread_participants participant
     LEFT JOIN phis.user_profiles profile
       ON profile.user_id = participant.user_id
     LEFT JOIN phis.site_groups grp
       ON grp.id = participant.group_id
     WHERE participant.thread_id = $1
     ORDER BY participant.participant_kind ASC, participant.id ASC`,
    [threadId],
  );
  return rows;
}

async function readMessageWindow(
  db: DbQueryable,
  threadId: number,
  options: { limit: number; beforeMessageId: number | null; includeInternal: boolean },
) {
  const params: unknown[] = [threadId, options.limit + 1];
  const conditions = ["message.thread_id = $1"];
  if (!options.includeInternal) {
    conditions.push(`(message.flags & ${PhisThreadMessageFlag.Internal}) = 0`);
  }
  if (options.beforeMessageId != null) {
    params.push(options.beforeMessageId);
    conditions.push(`message.id < $${params.length}`);
  }

  const { rows } = await db.query<ThreadMessageRow>(
    `SELECT message.id,
            message.author_kind,
            message.author_user_id,
            message.author_provider_id,
            ${userDisplayNameSql("profile")} AS author_display_name,
            profile.company_name AS author_company_name,
            message.body_text,
            message.body_markdown,
            message.source_lang,
            message.flags,
            message.meta,
            message.created_at,
            message.updated_at
     FROM phis.thread_messages message
     LEFT JOIN phis.user_profiles profile
       ON profile.user_id = message.author_user_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY message.created_at DESC, message.id DESC
     LIMIT $2`,
    params,
  );

  const hasMore = rows.length > options.limit;
  return {
    messages: hasMore ? rows.slice(0, options.limit).reverse() : rows.reverse(),
    hasMore,
  };
}

/**
 * Whether one reader may reach one thread, and nothing else about it.
 *
 * The same predicate `getThreadDetail` runs, without loading the conversation. It exists so that a
 * record hanging off a thread -- a Support ticket -- can be gated by the thread's answer rather than by
 * a second rule written over its own row. Two rules would eventually disagree, and the one that let
 * somebody in would be the one nobody had looked at.
 */
export async function canReaderSeeThread(
  siteId: number,
  reader: ThreadReader,
  threadId: number,
): Promise<boolean> {
  return await readThreadRow(getPool(), siteId, reader, threadId) != null;
}

/**
 * Whether a person takes part in a Support thread other than as a participant of their own: the ticket's
 * assignee, or a member of a group that sits in the thread (the queue's).
 */
export function supportStandingSql(threadParam: string, userExpr: string, siteParam: string, providersParam: string) {
  return `(EXISTS (
      SELECT 1 FROM phis.support_tickets held
      WHERE held.thread_id = ${threadParam} AND held.assignee_user_id = ${userExpr}
    ) OR EXISTS (
      SELECT 1
      FROM phis.thread_participants seated
      JOIN phis.site_group_members member ON member.group_id = seated.group_id
      JOIN phis.site_groups grp ON grp.id = member.group_id
      WHERE seated.thread_id = ${threadParam}
        AND (seated.flags & ${PhisThreadParticipantFlag.Left}) = 0
        AND member.site_id = ${siteParam}
        AND member.user_id = ${userExpr}
        AND ${phiEffectiveMembershipSql("member", "grp", providersParam)}
    ))`;
}

/**
 * Which messages of a Support ticket's conversation may reach an Add-on, beyond `Internal` and
 * `Confidential` (THREADS.md section 12, "The ticket type decides what leaves").
 *
 * A ticket whose type is not `External` mirrors nothing: an integration linked to it -- one a Supporter
 * forwarded the work to -- reads its own messages and no one else's. Where the type is `External`, the
 * requester's words still leave only with their consent, recorded on their participation when they wrote;
 * until then only the Staff side does. What an Add-on wrote itself was never anybody else's to withhold.
 *
 * Withheld here means what `Confidential` means to an Add-on: the message is there and its text is not.
 */
async function readSupportExportRule(
  db: DbQueryable,
  siteId: number,
  threadId: number,
  providerId: string,
  participants: readonly ThreadParticipantRow[],
) {
  const { rows } = await db.query<{ type_flags: number }>(
    `SELECT type.flags AS type_flags
     FROM phis.support_tickets ticket
     JOIN phis.support_ticket_types type ON type.id = ticket.type_id
     WHERE ticket.thread_id = $1`,
    [threadId],
  );
  const external = ((rows[0]?.type_flags ?? 0) & PhisSupportTicketTypeFlag.External) !== 0;
  const silentRequesters = new Set(participants
    .filter((participant) =>
      participant.user_id != null
      // A former requester (`Left`) keeps their answer for what they wrote.
      && (participant.flags & (PhisThreadParticipantFlag.Requester | PhisThreadParticipantFlag.Left)) !== 0
      && (participant.flags & PhisThreadParticipantFlag.ExternalConsent) === 0)
    .map((participant) => participant.user_id));
  // A former requester who still works the ticket is heard as whoever they are now.
  const former = participants
    .filter((participant) => (participant.flags & PhisThreadParticipantFlag.Left) !== 0
      && silentRequesters.has(participant.user_id))
    .map((participant) => participant.user_id);
  if (external && former.length > 0) {
    const { rows: standing } = await db.query<{ user_id: number }>(
      `SELECT former.user_id FROM unnest($2::int[]) AS former(user_id)
       WHERE ${supportStandingSql("$1", "former.user_id", "$3", "$4")}`,
      [threadId, former, siteId, await readPhiMembershipProviderIds(siteId)],
    );
    for (const row of standing) silentRequesters.delete(row.user_id);
  }
  return (row: ThreadMessageRow) => {
    if (row.author_provider_id === providerId) return true;
    if (!external) return false;
    /*
     * A person's message whose author is gone (their account was deleted): whether they consented went
     * with their participation, so it is withheld like a silent requester's. What a system or an
     * integration wrote has no author user and is not a person's.
     */
    if (row.author_kind === PHIS_THREAD_AUTHOR_KIND_USER && row.author_user_id == null) return false;
    return row.author_user_id == null || !silentRequesters.has(row.author_user_id);
  };
}

export async function getThreadDetail(
  siteId: number,
  reader: ThreadReader,
  threadId: number,
  options: { messageLimit?: number; beforeMessageId?: number | null } = {},
): Promise<PhisThreadDetail | null> {
  const pool = getPool();
  // Asked once: the row's columns and the messages' visibility both depend on it.
  const includeInternal = await readerIsStaff(pool, siteId, reader);
  const thread = await readThreadRow(pool, siteId, reader, threadId, includeInternal);
  if (!thread) {
    return null;
  }

  const limit = Math.max(
    1,
    Math.min(PHIS_THREAD_MESSAGE_MAX_PAGE_SIZE, options.messageLimit ?? PHIS_THREAD_MESSAGE_PAGE_SIZE),
  );
  const [participants, window] = await Promise.all([
    readParticipants(pool, threadId),
    readMessageWindow(pool, threadId, {
      limit,
      beforeMessageId: options.beforeMessageId ?? null,
      includeInternal,
    }),
  ]);

  if (thread.kind === PhisThreadKind.Notice && reader.kind === "user" && thread.notice_provider_id !== null) {
    await renderNoticeTexts(pool, { siteId, userId: reader.userId, threads: [thread], messages: window.messages });
  }
  const assets = await readMessageAssets(pool, threadId, window.messages.map((row) => row.id));
  const mayLeave = reader.kind === "provider" && thread.kind === PhisThreadKind.Support
    ? await readSupportExportRule(pool, siteId, threadId, reader.providerId, participants)
    : undefined;
  return {
    thread: projectThread(thread),
    participants: participants
      .filter((participant) => (participant.flags & PhisThreadParticipantFlag.Left) === 0)
      .map(projectParticipant),
    messages: window.messages.map((row) => projectMessage(row, reader, assets.get(row.id) ?? [], mayLeave)),
    hasMoreMessages: window.hasMore,
  };
}

/**
 * Resolves the declared source language, or refuses it.
 *
 * Two kinds of writer declare one: an integration, from something it has (a mail header, the locale of
 * a form's page), and a person, in the picker beside the composer -- which opens on the language they
 * read in and offers the Site's languages. Both arrive here and both are stored without `LangDetected`,
 * because both are a declaration rather than a guess. The Site routes call this themselves before they
 * write anything, so a refused key is a 400 for the body that sent it and never half a transaction.
 *
 * The vocabulary is the platform's locale capability table and deliberately not the Site's own locale
 * list: what a Site publishes in is one question, and what a person wrote in is another. A customer
 * writing Portuguese to a Site that runs German and English has still written Portuguese, and dropping
 * the fact because the Site does not publish it would lose exactly what makes the field worth having.
 *
 * Absent, null or empty is `not declared` and stores null. Anything else that is not a key the table
 * knows -- a number, an object, `xx` -- is refused rather than quietly nulled: a picker that sends an
 * unknown key is broken, and the writer would never learn it. Aliases resolve -- `zh-CN` is stored as
 * `zh-Hans`, `de_de` as `de-DE` -- so one language is one key however it arrived.
 */
export function normalizeMessageSourceLang(value: unknown) {
  if (value != null && typeof value !== "string") {
    throw new PhisThreadError("The message language has to be a locale key.");
  }
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    return null;
  }

  const capability = resolvePhiLocaleCapability(raw);
  if (!capability) {
    throw new PhisThreadError(`Unknown message language: ${raw}`);
  }

  return capability.locale;
}

/**
 * Normalizes what a writer asked for against what they are.
 *
 * `Internal` is Staff's to set, because it is what a note past a customer is made of; `Imported` and
 * `Edited` are Core's own record of where a message came from. What is left -- `Confidential` -- anybody
 * may set, including the customer who just pasted a password into a Support thread.
 *
 * An Add-on importing a message may set `Internal` too (`@phis/contracts/threads`, `create`): it narrows
 * who reads what the Add-on brought in, and so cannot put anything in front of somebody who could not
 * read it before.
 */
function normalizeMessageFlags(requested: number | undefined, input: {
  isStaff: boolean;
  imported: boolean;
  reader: ThreadReader;
}) {
  const asked = Number.isSafeInteger(requested) ? (requested as number) : 0;
  let flags = asked & PhisThreadMessageFlag.Confidential;
  const mayMarkInternal = input.isStaff || (input.imported && input.reader.kind === "provider");
  if (mayMarkInternal && (asked & PhisThreadMessageFlag.Internal) !== 0) {
    flags |= PhisThreadMessageFlag.Internal;
  }
  if (input.imported) {
    flags |= PhisThreadMessageFlag.Imported;
  }
  return flags;
}

function authorMeta(
  meta: Record<string, unknown> | undefined,
  externalAuthor: { name: string; url?: string } | null | undefined,
) {
  const base = { ...(meta ?? {}) };
  if (externalAuthor?.name) {
    base.externalAuthorName = externalAuthor.name;
  }
  if (externalAuthor?.url) {
    base.externalAuthorUrl = externalAuthor.url;
  }
  return base;
}

async function assertParticipantsExist(
  db: DbQueryable,
  siteId: number,
  userIds: number[],
  groupIds: number[],
) {
  if (userIds.length > 0) {
    const { rows } = await db.query<{ user_id: number }>(
      `SELECT membership.user_id
       FROM phis.user_site_memberships membership
       WHERE membership.site_id = $1
         AND membership.user_id = ANY($2::int[])`,
      [siteId, userIds],
    );
    if (rows.length !== userIds.length) {
      throw new PhisThreadError("One or more thread participants are not members of this Site.");
    }
  }

  if (groupIds.length > 0) {
    const { rows } = await db.query<{ id: number }>(
      `SELECT grp.id
       FROM phis.site_groups grp
       WHERE grp.site_id = $1
         AND grp.id = ANY($2::int[])
         AND grp.retired_at IS NULL`,
      [siteId, groupIds],
    );
    if (rows.length !== groupIds.length) {
      throw new PhisThreadError("One or more thread participant groups are invalid for this Site.");
    }
  }
}

async function insertParticipants(
  db: DbQueryable,
  input: {
    threadId: number;
    userIds: number[];
    groupIds: number[];
    requesterUserId?: number | null;
    /** The requester has been told the conversation is mirrored outside, and said yes. */
    requesterExternalConsent?: boolean;
  },
) {
  for (const userId of input.userIds) {
    const isRequester = userId === input.requesterUserId;
    const flags = isRequester
      ? PhisThreadParticipantFlag.Requester
        | (input.requesterExternalConsent ? PhisThreadParticipantFlag.ExternalConsent : 0)
      : 0;
    await db.query(
      `INSERT INTO phis.thread_participants (thread_id, participant_kind, user_id, flags)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [input.threadId, PHIS_THREAD_PARTICIPANT_KIND_USER, userId, flags],
    );
  }

  for (const groupId of input.groupIds) {
    await db.query(
      `INSERT INTO phis.thread_participants (thread_id, participant_kind, group_id, flags)
       VALUES ($1, $2, $3, 0)
       ON CONFLICT DO NOTHING`,
      [input.threadId, PHIS_THREAD_PARTICIPANT_KIND_GROUP, groupId],
    );
  }
}

async function insertMessage(
  db: DbQueryable,
  input: {
    siteId: number;
    threadId: number;
    authorUserId: number | null;
    authorProviderId: string | null;
    bodyText: string;
    bodyMarkdown: string | null;
    sourceLang: string | null;
    flags: number;
    meta: Record<string, unknown>;
    externalRef?: string | null;
    referenceProviderId?: string | null;
  },
) {
  const authorKind = input.authorProviderId
    ? PHIS_THREAD_AUTHOR_KIND_INTEGRATION
    : input.authorUserId != null
      ? PHIS_THREAD_AUTHOR_KIND_USER
      : PHIS_THREAD_AUTHOR_KIND_SYSTEM;

  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO phis.thread_messages (
       thread_id,
       author_kind,
       author_user_id,
       author_provider_id,
       body_text,
       body_markdown,
       source_lang,
       flags,
       meta
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     RETURNING id`,
    [
      input.threadId,
      authorKind,
      input.authorUserId,
      input.authorProviderId,
      input.bodyText,
      input.bodyMarkdown,
      input.sourceLang,
      input.flags,
      JSON.stringify(input.meta),
    ],
  );

  const messageId = rows[0]?.id;
  if (!messageId) {
    throw new PhisThreadError("Failed to write the thread message.");
  }

  // The integration's own message is an import; one it wrote for a person keeps only its reference.
  const referenceHolder = input.authorProviderId ?? input.referenceProviderId ?? null;
  if (input.externalRef && referenceHolder) {
    await db.query(
      `INSERT INTO phis.thread_message_refs (site_id, provider_id, external_id, message_id, flags)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        input.siteId,
        referenceHolder,
        input.externalRef,
        messageId,
        input.authorProviderId ? PHIS_THREAD_MESSAGE_REF_IMPORTED : 0,
      ],
    );
  }

  await db.query(
    `UPDATE phis.threads
     SET last_message_id = $2,
         last_public_message_id = CASE WHEN $3 THEN last_public_message_id ELSE $2 END,
         updated_at = NOW()
     WHERE id = $1`,
    [input.threadId, messageId, (input.flags & PhisThreadMessageFlag.Internal) !== 0],
  );

  if (input.authorUserId != null) {
    await db.query(
      `INSERT INTO phis.thread_reads (thread_id, user_id, last_read_message_id, read_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (thread_id, user_id) DO UPDATE
       SET last_read_message_id = EXCLUDED.last_read_message_id,
           read_at = EXCLUDED.read_at`,
      [input.threadId, input.authorUserId, messageId],
    );
  }

  /*
   * What the linked Add-ons are owed, written with the message rather than after it.
   *
   * `exceptProviderId` is the author: a message an integration just imported is not news to that
   * integration, and telling it anyway is how two systems come to write the same sentence to each
   * other without end.
   */
  await enqueuePhisAddonThreadEventWithDb(db, {
    siteId: input.siteId,
    threadId: input.threadId,
    event: PHIS_ADDON_EVENTS.threadMessageCreated,
    payload: { messageId },
    exceptProviderId: input.authorProviderId,
  });

  return messageId;
}

/**
 * Whether the Site offers this kind of thread, asked before one is written.
 *
 * The listing predicate asks the same question, so a thread whose kind is not offered would be written
 * and then be invisible to everybody, including whoever wrote it.
 */
async function assertKindAvailable(db: DbQueryable, siteId: number, kind: PhisThreadKindValue) {
  if (kind === PhisThreadKind.File) {
    // One per person and Site, so it is never opened as a new thread with a first message and participants.
    throw new PhisThreadError("A person's file opens on first asking for it (threads:v1 fileOf), not as a new thread.");
  }
  if (kind === PhisThreadKind.Notice) {
    // One per sender, topic and key, addressed by its declared audience rather than by participants.
    throw new PhisThreadError("A notice is raised through notices:v1 by Core or an Add-on, not opened as a thread.");
  }
  const { rows } = await db.query<{ flags: number }>(
    `SELECT flags FROM phis.site_thread_config WHERE site_id = $1`,
    [siteId],
  );
  const flags = rows[0]?.flags ?? 0;
  if ((flags & siteThreadKindFlagOf(kind)) === 0) {
    throw new PhisThreadError("This Site does not offer threads of this kind.");
  }
}

/**
 * Opens a thread on a caller's own transaction.
 *
 * A Support ticket and its thread are written together or not at all -- a ticket whose conversation
 * failed to open is a record nobody can answer -- so the work is here, on whatever handle the caller
 * already holds, and `createThread` is the same thing with a transaction of its own around it.
 */
export async function createThreadWithDb(
  client: DbQueryable,
  input: CreateThreadInput,
): Promise<{ id: number }> {
  {
    await assertKindAvailable(client, input.siteId, input.kind);

    const userIds = normalizeUniqueIds(input.participantUserIds);
    const groupIds = normalizeUniqueIds(input.participantGroupIds);
    const openerId = input.createdByUserId ?? null;
    const participantUserIds = openerId != null && !userIds.includes(openerId)
      ? [...userIds, openerId]
      : userIds;

    if (participantUserIds.length === 0 && groupIds.length === 0) {
      throw new PhisThreadError("A thread needs at least one participant.");
    }
    await assertParticipantsExist(client, input.siteId, participantUserIds, groupIds);

    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO phis.threads (
         site_id,
         kind,
         status,
         subject,
         flags,
         owner_provider_id,
         created_by_user_id
       )
       VALUES ($1, $2, $3, $4, 0, $5, $6)
       RETURNING id`,
      [
        input.siteId,
        input.kind,
        PhisThreadStatus.Open,
        input.subject ?? null,
        input.ownerProviderId ?? null,
        openerId,
      ],
    );

    const threadId = rows[0]?.id;
    if (!threadId) {
      throw new PhisThreadError("Failed to open the thread.");
    }

    await insertParticipants(client, {
      threadId,
      userIds: participantUserIds,
      groupIds,
      requesterUserId: input.requesterUserId ?? null,
      requesterExternalConsent: input.requesterExternalConsent ?? false,
    });

    const isStaff = await readerIsStaff(
      client,
      input.siteId,
      openerId != null ? { kind: "user", userId: openerId } : { kind: "system" },
    );

    const messageId = await insertMessage(client, {
      siteId: input.siteId,
      threadId,
      authorUserId: openerId,
      authorProviderId: input.ownerProviderId ?? null,
      bodyText: input.message,
      bodyMarkdown: input.messageMarkdown ?? null,
      sourceLang: normalizeMessageSourceLang(input.messageSourceLang),
      flags: normalizeMessageFlags(input.messageFlags, {
        isStaff,
        imported: Boolean(input.externalRef),
        reader: openerId != null ? { kind: "user", userId: openerId } : { kind: "system" },
      }),
      meta: authorMeta(input.messageMeta, input.externalAuthor),
      externalRef: input.externalRef ?? null,
      referenceProviderId: input.referenceProviderId ?? null,
    });

    await attachAssetsWithDb(client, {
      siteId: input.siteId,
      messageId,
      assetIds: input.assetIds ?? [],
      attacherUserId: openerId,
      attacherProviderId: input.ownerProviderId ?? null,
    });

    return { id: threadId };
  }
}

export async function createThread(input: CreateThreadInput): Promise<PhisThreadDetail> {
  const threadId = await withTransaction(async (client) => {
    if (input.createdByUserId != null) {
      // The Site's own answer first: a kind nobody offers is refused as such, whoever asks.
      await assertKindAvailable(client, input.siteId, input.kind);
      const openerId = input.createdByUserId;
      await assertPersonMayOpen(
        client,
        input.siteId,
        openerId,
        input.kind,
        normalizeUniqueIds(input.participantUserIds).filter((userId) => userId !== openerId),
        normalizeUniqueIds(input.participantGroupIds),
      );
    }
    return (await createThreadWithDb(client, input)).id;
  });

  schedulePhisAddonEventDelivery(input.siteId);

  const openerId = input.createdByUserId ?? null;
  const reader: ThreadReader = openerId != null
    ? { kind: "user", userId: openerId }
    : input.ownerProviderId
      ? { kind: "provider", providerId: input.ownerProviderId }
      : { kind: "system" };
  const detail = await getThreadDetail(input.siteId, reader, threadId);
  if (!detail) {
    throw new PhisThreadError("The thread was opened and could not be read back.");
  }
  return detail;
}

/**
 * Adds a message to a thread the reader may reach.
 *
 * Idempotent where an integration names its own reference: the same `externalRef` answers with the
 * thread as it stands rather than writing a second message, which is what a webhook delivered twice
 * needs.
 */
/**
 * A ticket's queue members answer it from Editor on (`lib/support-reach.ts`): somebody who stands in the
 * queue's group below Editor reads the conversation and does not write in it. The requester, an Admin or a
 * Maintainer, and whoever reaches the conversation otherwise (a direct participant) are not asked; a ticket in
 * triage has no queue and is answered with the Supporter role as before.
 */
async function assertSupportAnswerLevel(db: DbQueryable, siteId: number, threadId: number, userId: number) {
  const { rows } = await db.query<{ requester_user_id: number | null; level: number | null }>(
    `SELECT ticket.requester_user_id,
            CASE WHEN ticket.queue_id IS NULL THEN NULL ELSE ${supportQueueLevelSql("ticket.queue_id", "$3", "$4")} END AS level
     FROM phis.support_tickets ticket
     WHERE ticket.site_id = $1 AND ticket.thread_id = $2`,
    [siteId, threadId, userId, await readPhiMembershipProviderIds(siteId, transactionClient(db))],
  );
  const ticket = rows[0];
  const level = ticket?.level ?? 0;
  if (!ticket || ticket.requester_user_id === userId || level === 0 || level >= SUPPORT_WORKING_QUEUE_LEVEL) return;
  if ((await readCoreRoleFlags(db, siteId, userId) & (PhiBaseRole.Admin | PhiBaseRole.Maintainer)) !== 0) return;
  throw new PhisThreadError("Answering this ticket needs Editor in its queue.");
}

/**
 * The write of `addThreadMessage`, inside the caller's transaction: reads the thread through the reader's own
 * predicate, refuses an archived one (`PhisThreadError`) and a locked one (`PhisThreadLockedError`), writes the
 * message, its reference and its files, and moves a ticket where a person answered. Answers the message id, or
 * null where the reader cannot see the thread. Owes the thread's Add-on events in the transaction; scheduling
 * their delivery after the commit is the caller's. `externalRef` is written here without looking for an earlier
 * message of that reference: the caller that dedupes on it asks first (`addThreadMessage`, or under its own lock).
 */
export async function addThreadMessageWithDb(client: DbQueryable, input: AddThreadMessageInput): Promise<number | null> {
  const providerId = input.reader.kind === "provider" ? input.reader.providerId : null;
  const isStaff = await readerIsStaff(client, input.siteId, input.reader);
  const thread = await readThreadRow(client, input.siteId, input.reader, input.threadId, isStaff);
  if (!thread) {
    return null;
  }
  if (thread.status !== PhisThreadStatus.Open) {
    throw new PhisThreadError("This thread is archived.");
  }
  // From anybody, Staff and integrations included: whoever wants to write unlocks it first.
  if ((thread.flags & PhisThreadFlag.Locked) !== 0) {
    throw new PhisThreadLockedError();
  }

  const authorUserId = input.reader.kind === "user" ? input.reader.userId : null;
  if (thread.kind === PhisThreadKind.Support && authorUserId != null) {
    await assertSupportAnswerLevel(client, input.siteId, input.threadId, authorUserId);
  }

  const asked = normalizeMessageFlags(input.messageFlags, {
    isStaff,
    imported: Boolean(input.externalRef),
    reader: input.reader,
  });
  // Everything in a file is Staff's, whoever writes it and whatever they asked for: narrowing only.
  const flags = thread.kind === PhisThreadKind.File ? asked | PhisThreadMessageFlag.Internal : asked;
  const messageId = await insertMessage(client, {
    siteId: input.siteId,
    threadId: input.threadId,
    authorUserId,
    authorProviderId: providerId,
    bodyText: input.message,
    bodyMarkdown: input.messageMarkdown ?? null,
    sourceLang: normalizeMessageSourceLang(input.messageSourceLang),
    flags,
    meta: authorMeta(input.messageMeta, input.externalAuthor),
    externalRef: input.externalRef ?? null,
    referenceProviderId: input.referenceProviderId ?? null,
  });
  // A person answering in a ticket's conversation moves the ticket; an integration's message does not.
  if (thread.kind === PhisThreadKind.Support && authorUserId != null && providerId == null) {
    await recordSupportTicketMessageWithDb(client, {
      threadId: input.threadId,
      authorUserId,
      visibleToRequester: (flags & PhisThreadMessageFlag.Internal) === 0,
    });
  }

  await attachAssetsWithDb(client, {
    siteId: input.siteId,
    messageId,
    assetIds: input.assetIds ?? [],
    attacherUserId: authorUserId,
    attacherProviderId: providerId,
  });
  return messageId;
}

export async function addThreadMessage(input: AddThreadMessageInput): Promise<PhisThreadDetail | null> {
  const pool = getPool();
  const providerId = input.reader.kind === "provider" ? input.reader.providerId : null;
  const referenceHolder = providerId ?? input.referenceProviderId ?? null;

  if (input.externalRef && referenceHolder) {
    const { rows } = await pool.query<{ message_id: number }>(
      `SELECT message_id
       FROM phis.thread_message_refs
       WHERE site_id = $1 AND provider_id = $2 AND external_id = $3`,
      [input.siteId, referenceHolder, input.externalRef],
    );
    if (rows[0]) {
      return getThreadDetail(input.siteId, input.reader, input.threadId);
    }
  }

  const found = await withTransaction(async (client) => (await addThreadMessageWithDb(client, input)) !== null);
  if (!found) {
    return null;
  }

  schedulePhisAddonEventDelivery(input.siteId);

  return getThreadDetail(input.siteId, input.reader, input.threadId);
}

export async function addThreadParticipants(
  input: AddThreadParticipantsInput,
): Promise<PhisThreadDetail | null> {
  const found = await withTransaction(async (client) => {
    const thread = await readThreadRow(client, input.siteId, input.reader, input.threadId);
    if (!thread) {
      return false;
    }

    const userIds = normalizeUniqueIds(input.participantUserIds);
    const groupIds = normalizeUniqueIds(input.participantGroupIds);
    if (userIds.length === 0 && groupIds.length === 0) {
      return true;
    }
    // A file is read by who keeps the Site's files, never by participants -- the person least of all.
    if (thread.kind === PhisThreadKind.File) {
      throw new PhisThreadError("A person's file has no participants.");
    }
    // Addressed by its audience, read when it is read: a participant would be somebody it was not for.
    if (thread.kind === PhisThreadKind.Notice) {
      throw new PhisThreadError("A notice has no participants; it is addressed by its audience.");
    }

    await assertParticipantsExist(client, input.siteId, userIds, groupIds);
    if (input.reader.kind === "user") {
      await assertPersonMayAdd(client, input.siteId, input.reader.userId, thread.kind, userIds, groupIds);
    }
    await insertParticipants(client, { threadId: input.threadId, userIds, groupIds });
    await client.query(
      `UPDATE phis.threads SET updated_at = NOW() WHERE id = $1`,
      [input.threadId],
    );
    return true;
  });
  if (!found) {
    return null;
  }

  return getThreadDetail(input.siteId, input.reader, input.threadId);
}

/**
 * A file is only ever added to, by people and by the Add-ons that write what happened into it (`fileOf`):
 * archived or locked it would take nothing more, and there is no second file to write into instead.
 */
const FILE_STAYS_OPEN = "A person's file stays open; it is neither archived nor locked.";

/**
 * A notice mirrors a condition only its sender can see clear: it is archived when the sender resolves it
 * and opened again by the next raise. Staff read it, mark it read and reply; they neither archive nor lock it.
 */
const NOTICE_BELONGS_TO_SENDER = "A notice is opened and closed by its sender; it is neither archived nor locked by hand.";

/** Whether this person is the thread's requester, who neither locks nor archives a Support thread. */
async function isThreadRequester(db: DbQueryable, threadId: number, userId: number) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM phis.thread_participants
     WHERE thread_id = $1 AND user_id = $2 AND (flags & $3) <> 0`,
    [threadId, userId, PhisThreadParticipantFlag.Requester],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Locks a thread against new messages, or opens it again.
 *
 * A lock is not an archive: the thread stays where it is in everybody's list and stays readable, it
 * only takes nothing new. Whoever may change the status may set it, by the same rule, and the requester
 * of a Support thread may not, for the reason they may not archive it.
 */
export async function setThreadLocked(input: {
  siteId: number;
  threadId: number;
  reader: ThreadReader;
  locked: boolean;
}) {
  let seen = false;
  await withTransaction(async (client) => {
    const thread = await readThreadRow(client, input.siteId, input.reader, input.threadId);
    if (!thread) return;
    seen = true;
    if (thread.kind === PhisThreadKind.File) {
      throw new PhisThreadError(FILE_STAYS_OPEN);
    }
    if (thread.kind === PhisThreadKind.Notice) {
      throw new PhisThreadError(NOTICE_BELONGS_TO_SENDER);
    }
    if (thread.kind === PhisThreadKind.Support && input.reader.kind === "user") {
      if (await isThreadRequester(client, input.threadId, input.reader.userId)) {
        throw new PhisThreadError("The requester of a Support thread cannot lock it.");
      }
    }
    if (!await mayChangeThreadStatus(client, input.siteId, input.reader, thread)) {
      throw new PhisThreadError(
        "Only whoever opened this thread, Staff, or a Manager of a group in it may lock it.",
      );
    }
    await client.query(
      `UPDATE phis.threads
       SET flags = CASE WHEN $2 THEN flags | $3 ELSE flags & ~$3::int END,
           updated_at = NOW()
       WHERE id = $1
         AND ((flags & $3) <> 0) IS DISTINCT FROM $2`,
      [input.threadId, input.locked, PhisThreadFlag.Locked],
    );
  });
  return seen;
}

/**
 * Whether this person may close a thread for everyone in it, or open it again.
 *
 * Archiving is one status on one row, so it is never a private act: whoever does it ends the conversation
 * for every participant. That is the opener's to decide, Staff's, and -- where groups take part -- their
 * Managers', who answer for what happens in the group. A participant who is none of these reads and
 * writes like the others and is refused this one act. Callers that are not a person (an Add-on, Core
 * itself) reached the thread through their own rules already and are not asked again.
 */
async function mayChangeThreadStatus(
  db: DbQueryable,
  siteId: number,
  reader: ThreadReader,
  thread: { id: number; created_by_user_id: number | null },
) {
  if (reader.kind !== "user") return true;
  if (thread.created_by_user_id === reader.userId) return true;
  if (await readerIsStaff(db, siteId, reader)) return true;
  const { rows } = await db.query<{ group_id: number }>(
    `SELECT group_id FROM phis.thread_participants
     WHERE thread_id = $1 AND participant_kind = 1 AND (flags & ${PhisThreadParticipantFlag.Left}) = 0`,
    [thread.id],
  );
  const standing = await readGroupStanding(db, siteId, reader.userId, rows.map((row) => row.group_id));
  return [...standing.values()].some(
    (group) => (group.level & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager,
  );
}

/**
 * Moves a thread between open and archived.
 *
 * On a transaction, although the update is one statement, because it is not the only thing that has to
 * happen: the Add-ons linked to this thread are owed the change, and a notification written outside the
 * transaction that caused it is one that can survive a rollback and announce something that never was.
 *
 * A status that is already the one asked for answers yes and writes nothing -- the caller wanted the
 * thread archived and it is, which is not a failure and is not a change worth telling anybody about.
 */
export async function setThreadStatus(input: {
  siteId: number;
  threadId: number;
  reader: ThreadReader;
  status: PhisThreadStatusValue;
}) {
  let changed = false;
  let seen = false;

  await withTransaction(async (client) => {
    const thread = await readThreadRow(client, input.siteId, input.reader, input.threadId);
    if (thread) {
      seen = true;
      if (thread.kind === PhisThreadKind.File) {
        throw new PhisThreadError(FILE_STAYS_OPEN);
      }
      if (thread.kind === PhisThreadKind.Notice) {
        throw new PhisThreadError(NOTICE_BELONGS_TO_SENDER);
      }
      if (thread.kind === PhisThreadKind.Support && input.reader.kind === "user") {
        // An archived thread takes no more messages, so the requester closing it would leave the queue
        // unable to answer the ticket it is still working. Its status follows the ticket's workflow.
        if (await isThreadRequester(client, input.threadId, input.reader.userId)) {
          throw new PhisThreadError("The requester of a Support thread cannot change its status.");
        }
      }
      if (!await mayChangeThreadStatus(client, input.siteId, input.reader, thread)) {
        throw new PhisThreadError(
          "Only whoever opened this thread, Staff, or a Manager of a group in it may change its status.",
        );
      }
      const { rowCount } = await client.query(
        `UPDATE phis.threads
         SET status = $2,
             updated_at = NOW()
         WHERE id = $1
           AND status IS DISTINCT FROM $2`,
        [input.threadId, input.status],
      );
      changed = (rowCount ?? 0) > 0;
      if (changed) {
        await enqueuePhisAddonThreadEventWithDb(client, {
          siteId: input.siteId,
          threadId: input.threadId,
          event: PHIS_ADDON_EVENTS.threadStatusChanged,
          payload: { status: input.status },
          exceptProviderId: input.reader.kind === "provider" ? input.reader.providerId : null,
        });
      }
    }
  });

  if (changed) {
    schedulePhisAddonEventDelivery(input.siteId);
  }
  return seen;
}

export async function markThreadRead(
  siteId: number,
  userId: number,
  threadId: number,
  messageId?: number | null,
) {
  const pool = getPool();
  const thread = await readThreadRow(pool, siteId, { kind: "user", userId }, threadId);
  if (!thread) {
    return false;
  }
  if (messageId != null) {
    // A read mark is an id compared against this thread's messages; one from another thread would move
    // the mark by whatever that id happens to be.
    const { rowCount } = await pool.query(
      `SELECT 1 FROM phis.thread_messages WHERE id = $1 AND thread_id = $2`,
      [messageId, threadId],
    );
    if ((rowCount ?? 0) === 0) {
      throw new PhisThreadError("The message is not part of this thread.");
    }
  }

  await pool.query(
    `INSERT INTO phis.thread_reads (thread_id, user_id, last_read_message_id, read_at)
     VALUES ($1, $2, COALESCE($3::int, $4::int), NOW())
     ON CONFLICT (thread_id, user_id) DO UPDATE
     SET last_read_message_id = GREATEST(
           COALESCE(phis.thread_reads.last_read_message_id, 0),
           COALESCE(EXCLUDED.last_read_message_id, 0)
         ),
         read_at = EXCLUDED.read_at`,
    [threadId, userId, messageId ?? null, thread.last_message_id],
  );
  return true;
}

/**
 * The thread carrying one of an Add-on's own message references.
 *
 * How an actorless Add-on arrives at a thread at all: it finds its way back to a conversation it
 * already recorded something about, and to no other. The reach is still checked, so a reference that
 * outlived its link answers null.
 */
export async function findThreadByExternalRef(input: {
  siteId: number;
  providerId: string;
  externalRef: string;
}): Promise<PhisThreadDetail | null> {
  const pool = getPool();
  const { rows } = await pool.query<{ thread_id: number }>(
    `SELECT message.thread_id
     FROM phis.thread_message_refs ref
     JOIN phis.thread_messages message
       ON message.id = ref.message_id
     WHERE ref.site_id = $1
       AND ref.provider_id = $2
       AND ref.external_id = $3`,
    [input.siteId, input.providerId, input.externalRef],
  );

  const threadId = rows[0]?.thread_id;
  if (!threadId) {
    return null;
  }
  return getThreadDetail(
    input.siteId,
    { kind: "provider", providerId: input.providerId },
    threadId,
  );
}

/**
 * The file of one member of the Site, opened on first asking (`threads:v1` `fileOf`); null for a user who
 * is not a member, for whom nothing is opened.
 *
 * Opened empty and as Core's own: no opening message, no participants -- the person is never one -- no
 * owner, no opener, no subject. Whoever keeps the Site's files reads it and writes into it, and the
 * Add-on that asked first is not its owner, because every Add-on that reports about the person writes
 * into the same one. Two requests asking at once take turns under an advisory lock and the second reads
 * what the first wrote; the primary key of `thread_files` would refuse a second file regardless. Whether
 * the caller may ask is the caller's question.
 */
export async function ensureThreadFile(siteId: number, userId: number): Promise<number | null> {
  const read = async (db: DbQueryable) => {
    const { rows } = await db.query<{ thread_id: number }>(
      `SELECT thread_id FROM phis.thread_files WHERE site_id = $1 AND user_id = $2`,
      [siteId, userId],
    );
    return rows[0]?.thread_id ?? null;
  };
  const member = async (db: DbQueryable) => ((await db.query(
    `SELECT 1 FROM phis.user_site_memberships WHERE site_id = $1 AND user_id = $2`,
    [siteId, userId],
  )).rowCount ?? 0) > 0;

  const pool = getPool();
  // Somebody who is no member (any more) is handed no file, also where one of theirs is still kept.
  if (!await member(pool)) return null;
  const known = await read(pool);
  if (known != null) return known;

  return withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [JSON.stringify(["thread-file", siteId, userId])]);
    const opened = await read(client);
    if (opened != null) return opened;
    if (!await member(client)) return null;
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO phis.threads (site_id, kind, status, subject, flags)
       VALUES ($1, $2, $3, NULL, 0)
       RETURNING id`,
      [siteId, PhisThreadKind.File, PhisThreadStatus.Open],
    );
    const threadId = rows[0]!.id;
    await client.query(
      `INSERT INTO phis.thread_files (site_id, user_id, thread_id) VALUES ($1, $2, $3)`,
      [siteId, userId, threadId],
    );
    return threadId;
  });
}

/** Which kinds of thread this Site offers, as the materialized flags say. */
export async function readSiteThreadKinds(siteId: number) {
  const pool = getPool();
  const { rows } = await pool.query<{ flags: number; requester_window_days: number }>(
    `SELECT flags, requester_window_days
     FROM phis.site_thread_config
     WHERE site_id = $1`,
    [siteId],
  );
  return {
    flags: rows[0]?.flags ?? 0,
    requesterWindowDays: rows[0]?.requester_window_days ?? 14,
  };
}

/**
 * Who this person may address, and in what.
 *
 * Visibility runs through groups: somebody is offered here because the actor already shares a group
 * with them, which is the same reason they can be seen at all. The Site's user list stays out of it --
 * a picker that could name anybody would be a directory, and an address is never part of the answer.
 *
 * Admin and Maintainer are the one widening, and it is authority to *reach* rather than to read: they
 * may open a thread with any Staff member without sharing a group, which is what makes "ask the one
 * person who knows" possible on a Site where not everybody is grouped together. It opens no thread they
 * are not in.
 */
export async function listThreadCandidates(siteId: number, userId: number) {
  const pool = getPool();

  const actorRoleFlags = await readCoreRoleFlags(pool, siteId, userId);
  const mayReachAllStaff = (actorRoleFlags & (PhiBaseRole.Admin | PhiBaseRole.Maintainer)) !== 0;

  const { rows: groups } = await pool.query<{
    id: number;
    name: string;
    flags: number;
  }>(
    `SELECT grp.id, grp.name, grp.flags
     FROM phis.site_groups grp
     JOIN phis.site_group_members member
       ON member.group_id = grp.id
      AND member.site_id = grp.site_id
     WHERE grp.site_id = $1
       AND member.user_id = $2
       AND grp.retired_at IS NULL
       AND (member.valid_until IS NULL OR member.valid_until > NOW())
     ORDER BY grp.name ASC, grp.id ASC`,
    [siteId, userId],
  );

  const { rows: users } = await pool.query<{
    id: number;
    display_name: string | null;
    company_name: string | null;
    show_company: boolean;
  }>(
    `SELECT DISTINCT ON (account.id)
            account.id,
            ${userDisplayNameSql("profile")} AS display_name,
            profile.company_name,
            BOOL_OR((COALESCE(grp.flags, 0) & $3) <> 0) OVER (PARTITION BY account.id) AS show_company
     FROM phis.user_site_memberships claim
     JOIN phis.user_account_directory account
       ON account.id = claim.user_id
     LEFT JOIN phis.user_profiles profile
       ON profile.user_id = account.id
     LEFT JOIN phis.site_group_members member
       ON member.user_id = account.id
      AND member.site_id = claim.site_id
      -- Colleagues are direct members on both sides (owner, 2026-12-13).
      AND member.source_connection_key <> '${PHI_NESTED_CONNECTION_KEY}'
      AND (member.valid_until IS NULL OR member.valid_until > NOW())
     LEFT JOIN phis.site_groups grp
       ON grp.id = member.group_id
      AND grp.retired_at IS NULL
     WHERE claim.site_id = $1
       AND claim.user_id IN (${phiSiteStaffCandidateIdsSql("$1")})
       AND ${phiEffectiveCoreRoleFlagsSql("claim.site_id", "claim.user_id")} <> 0
       AND account.id <> $2
       AND (
         $4
         OR EXISTS (
           SELECT 1
           FROM phis.site_group_members shared
           JOIN phis.site_groups shared_group
             ON shared_group.id = shared.group_id
           WHERE shared.group_id = member.group_id
             AND shared.user_id = $2
             AND shared.site_id = claim.site_id
             AND shared_group.retired_at IS NULL
             AND shared.source_connection_key <> '${PHI_NESTED_CONNECTION_KEY}'
             AND (shared.valid_until IS NULL OR shared.valid_until > NOW())
         )
       )
     ORDER BY account.id, display_name ASC`,
    [siteId, userId, PhiSiteGroupFlags.ShowMemberCompany, mayReachAllStaff],
  );

  return {
    users: users.map((row) => ({
      userId: row.id,
      displayName: row.display_name,
      companyName: row.show_company ? row.company_name : null,
    })),
    groups: groups.map((row) => ({ id: row.id, name: row.name, flags: row.flags })),
  };
}

/**
 * Recomputes which kinds of thread the Site offers and writes the result to its thread configuration.
 *
 * The same shape declared Media Space kinds take, and for the same reason: availability is the union of
 * what the Modules of every *published* Area declare, so a draft never widens a running Site and
 * removing the last Module that declared a kind narrows it again on publish. Narrowing hides threads
 * rather than deleting anything.
 */
export async function materializeSiteThreadKindsWithDb(db: DbQueryable, siteId: number) {
  const { rows } = await db.query<{ kinds: unknown }>(
    `SELECT revision.tree_json #> '{preset,config,modules,threadKinds}' AS kinds
     FROM phis.site_area_scopes scope
     JOIN phis.site_area_revisions revision ON revision.id = scope.published_modules_revision_id
     WHERE scope.site_id = $1`,
    [siteId],
  );

  const declared = new Set<string>();
  for (const row of rows) {
    if (Array.isArray(row.kinds)) {
      for (const kind of row.kinds) {
        if (typeof kind === "string") declared.add(kind);
      }
    }
  }

  // A kind this release does not know is ignored rather than refused: a newer Module must not make an
  // older control plane reject a publish. The names come from the contract both ends read, so a Module
  // and this materialization cannot drift into spelling the same kind two ways.
  let flags = 0;
  for (const kind of PHIS_DECLARABLE_THREAD_KINDS) {
    if (declared.has(kind)) {
      flags |= PHIS_SITE_THREAD_KIND_FLAG_BY_DECLARATION[kind];
    }
  }

  await db.query(
    `INSERT INTO phis.site_thread_config (site_id, flags)
     VALUES ($1, $2)
     ON CONFLICT (site_id) DO UPDATE
     SET flags = EXCLUDED.flags,
         updated_at = NOW()
     WHERE phis.site_thread_config.flags IS DISTINCT FROM EXCLUDED.flags`,
    [siteId, flags],
  );
  return flags;
}

/**
 * Hanging files on a message, and the one question that has to be asked before they hang.
 *
 * Custody follows the uploader: a person writes into their own User Space, an Add-on into its own
 * ([design/THREADS.md](../../design/THREADS.md) section 5). So the check here is not "may you read this
 * Asset" but "is this yours" -- attaching somebody else's file would put a record on their quota that
 * they did not agree to carry, and would let a reader of one conversation drag a file out of another.
 *
 * The audience is not asked at all. It is the message's, and it stays the message's.
 */
/** A refused attachment is a refused thread write: the routes answer it as one, with a 400. */
export class PhisThreadAttachmentError extends PhisThreadError {}

async function attachAssetsWithDb(
  db: DbQueryable,
  input: {
    siteId: number;
    messageId: number;
    assetIds: readonly number[];
    attacherUserId: number | null;
    attacherProviderId: string | null;
  },
) {
  const assetIds = normalizeUniqueIds([...input.assetIds]);
  if (assetIds.length === 0) {
    return;
  }
  if (assetIds.length > PHIS_THREAD_MESSAGE_MAX_ASSETS) {
    throw new PhisThreadAttachmentError(
      `A message carries at most ${PHIS_THREAD_MESSAGE_MAX_ASSETS} files.`,
    );
  }

  const { rows } = await db.query<{ id: number }>(
    `SELECT asset.id
     FROM phis.media_assets asset
     JOIN phis.media_spaces space ON space.id = asset.space_id
     WHERE asset.site_id = $1
       AND asset.id = ANY($2::int[])
       AND (
         ($3::int IS NOT NULL AND space.kind = ${PhisMediaSpaceKind.User} AND space.user_id = $3::int)
         OR ($4::varchar IS NOT NULL AND space.kind = ${PhisMediaSpaceKind.Addon} AND space.addon_id = $4::varchar)
       )`,
    [input.siteId, assetIds, input.attacherUserId, input.attacherProviderId],
  );
  if (rows.length !== assetIds.length) {
    // One message for absent and for somebody else's: telling them apart would confirm that an Asset
    // this writer may not touch exists.
    throw new PhisThreadAttachmentError(
      "A message can only carry files of your own that this Site holds.",
    );
  }

  /*
   * The delivery policy is set here rather than trusted from the upload.
   *
   * An attachment is reached through the message that names it and by no other address, whichever Space
   * holds the bytes. Leaving the Asset's own policy as it came would let a file that was public before
   * it was attached stay public afterwards, which is not what attaching it said.
   *
   * That holds for a person's own uploads. An Add-on's file is different: its delivery is what the slot
   * it sits in declares, and the slot still serves it. Narrowing it here would quietly stop a public slot
   * from delivering, with the manifest still saying `public` -- and attaching a file that is already
   * public discloses nothing. So an Add-on's file keeps its slot's policy, whichever it is.
   */
  await db.query(
    `UPDATE phis.media_assets asset
     SET delivery_policy = ${PhiMediaDeliveryPolicy.Internal}, updated_at = NOW()
     FROM phis.media_spaces space
     WHERE space.id = asset.space_id
       AND space.kind = ${PhisMediaSpaceKind.User}
       AND asset.site_id = $1 AND asset.id = ANY($2::int[])
       AND asset.delivery_policy <> ${PhiMediaDeliveryPolicy.Internal}`,
    [input.siteId, assetIds],
  );

  for (const [index, assetId] of assetIds.entries()) {
    await db.query(
      `INSERT INTO phis.thread_message_assets (message_id, asset_id, sort_order)
       VALUES ($1, $2, $3)
       ON CONFLICT (message_id, asset_id) DO NOTHING`,
      [input.messageId, assetId, index],
    );
  }
}

/**
 * Whether one Asset hangs on one message of one thread, for the delivery route.
 *
 * Every part of the address is checked against the others. An Asset attached to a message of another
 * thread is not reachable through this one, so guessing an id gets nowhere that the thread's own
 * predicate has not already admitted the reader to.
 */
export async function readThreadMessageAsset(input: {
  siteId: number;
  reader: ThreadReader;
  threadId: number;
  messageId: number;
  assetId: number;
}) {
  const pool = getPool();
  // `Internal` is Staff's to read, and an attachment is not a way around that.
  const includeInternal = await readerIsStaff(pool, input.siteId, input.reader);
  const thread = await readThreadRow(pool, input.siteId, input.reader, input.threadId, includeInternal);
  if (!thread) {
    return null;
  }
  const { rows } = await pool.query<{ asset_id: number; flags: number }>(
    `SELECT link.asset_id, message.flags
     FROM phis.thread_message_assets link
     JOIN phis.thread_messages message ON message.id = link.message_id
     WHERE message.thread_id = $1
       AND message.id = $2
       AND link.asset_id = $3
       AND (message.flags & ${PhisThreadMessageFlag.Redacted}) = 0
       AND ($4::boolean OR (message.flags & ${PhisThreadMessageFlag.Internal}) = 0)`,
    [input.threadId, input.messageId, input.assetId, includeInternal],
  );
  if (!rows[0]) {
    return null;
  }
  /*
   * A `Confidential` message is withheld from an Add-on entirely, bodies and files alike. It is the one
   * flag that says where a thing may go rather than who may read it, and an attachment is a thing that
   * can go somewhere.
   */
  if (input.reader.kind === "provider"
    && (rows[0].flags & PhisThreadMessageFlag.Confidential) !== 0) {
    return null;
  }
  return { assetId: rows[0].asset_id };
}

export type ThreadMessageTranslationSource = {
  messageId: number;
  flags: number;
  /** `body_markdown` where there is one: control characters survive a translation, so it loses nothing. */
  body: string;
  /**
   * What the writer declared -- a person in the composer's picker, an integration from what it has -- or
   * what an earlier translation recognised (`LangDetected`); null for "whoever translates decides".
   */
  sourceLang: string | null;
};

/**
 * One message, prepared for a translation nobody keeps.
 *
 * The audience is the reader's, exactly as it is for an attachment: a `Redacted` message is nothing to
 * anybody, an `Internal` note is Staff's, and a `Confidential` body is withheld from anything that is not
 * a person on this Site. `Confidential` is *not* refused here, because it is refused for a reason this
 * function does not know -- a translation sends the body out of Core, which is the flag's whole subject --
 * and the route that is about to send it is where that reads as a rule rather than as a coincidence. The
 * flags come back so it can.
 *
 * **This message and nothing around it.** Sending the neighbouring messages along as translator context
 * was built here and taken out again: a preceding message can be arbitrarily long and can be in a third
 * language, and what a provider does with a long foreign-language context is something we have not
 * measured -- for DeepL, and cannot for an Add-on nobody has written yet. What was measured is only that
 * context is request-wide and not billed, which is an argument about cost and not about the answer. The
 * field stays in the provider contract, unused from here, until somebody measures what it does.
 */
export async function readThreadMessageForTranslation(input: {
  siteId: number;
  reader: ThreadReader;
  threadId: number;
  messageId: number;
}): Promise<ThreadMessageTranslationSource | null> {
  const pool = getPool();
  const includeInternal = await readerIsStaff(pool, input.siteId, input.reader);
  const thread = await readThreadRow(pool, input.siteId, input.reader, input.threadId, includeInternal);
  if (!thread) {
    return null;
  }

  const { rows } = await pool.query<{
    body_text: string;
    body_markdown: string | null;
    source_lang: string | null;
    flags: number;
  }>(
    `SELECT message.body_text, message.body_markdown, message.source_lang, message.flags
     FROM phis.thread_messages message
     WHERE message.thread_id = $1
       AND message.id = $2
       AND (message.flags & ${PhisThreadMessageFlag.Redacted}) = 0
       AND ($3::boolean OR (message.flags & ${PhisThreadMessageFlag.Internal}) = 0)`,
    [input.threadId, input.messageId, includeInternal],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  if (input.reader.kind === "provider"
    && (row.flags & PhisThreadMessageFlag.Confidential) !== 0) {
    return null;
  }

  return {
    messageId: input.messageId,
    flags: row.flags,
    body: row.body_markdown?.trim() || row.body_text,
    sourceLang: row.source_lang,
  };
}

/**
 * Keeps a language a translator recognised, for a message that declared none.
 *
 * The recognition arrives as a field on a translation somebody already paid for, so not keeping it would
 * mean the column stays empty for everything a person ever wrote -- and the column exists for the one
 * thing a reader cannot do: appear in a `WHERE` clause. Routing Portuguese enquiries to whoever speaks
 * Portuguese needs a stored value.
 *
 * **`LangDetected` comes with it, because a recognition is a guess.** An integration states the language
 * from something it has; a translator states what a model made of the text, which is right for a paragraph
 * and a coin toss for a message that says "bongo". Whatever routes or counts on this column has to be able
 * to see which of the two it has, and the flag is that difference rather than a comment somewhere.
 *
 * **A declared language is never overwritten**, which is what `source_lang IS NULL` in the predicate says:
 * the assertion of whoever delivered the message beats the guess of whoever translated it, and two
 * translations of the same message do not race each other into different answers. `updated_at` is left
 * alone and `Edited` is not set -- nobody changed this message.
 *
 * The answer is whether a row was written, for a caller that logs it. Nothing about it is worth failing a
 * translation over: the reader asked to read something, not to have a column filled in.
 */
export async function recordDetectedThreadMessageSourceLang(input: {
  siteId: number;
  threadId: number;
  messageId: number;
  locale: string;
}): Promise<boolean> {
  const capability = resolvePhiLocaleCapability(input.locale);
  if (!capability) {
    return false;
  }
  const { rowCount } = await getPool().query(
    `UPDATE phis.thread_messages AS message
        SET source_lang = $4,
            flags = message.flags | ${PhisThreadMessageFlag.LangDetected}
       FROM phis.threads AS thread
      WHERE thread.id = message.thread_id
        AND thread.site_id = $1
        AND message.thread_id = $2
        AND message.id = $3
        AND message.source_lang IS NULL`,
    [input.siteId, input.threadId, input.messageId, capability.locale],
  );
  return (rowCount ?? 0) > 0;
}

/** What still hangs on a message, asked from the Asset's side by the delete path. */
/**
 * Which of these Assets a message on this Site still carries.
 *
 * For a caller about to give files up in bulk: an attached one is evidence a thread still holds, and the
 * deferred foreign key would refuse the whole transaction at commit rather than just that file.
 */
export async function listThreadAttachedAssetIdsWithDb(
  db: DbQueryable,
  siteId: number,
  assetIds: readonly number[],
) {
  if (assetIds.length === 0) {
    return [];
  }
  const { rows } = await db.query<{ asset_id: number }>(
    `SELECT DISTINCT link.asset_id
     FROM phis.thread_message_assets link
     JOIN phis.thread_messages message ON message.id = link.message_id
     JOIN phis.threads thread ON thread.id = message.thread_id
     WHERE thread.site_id = $1 AND link.asset_id = ANY($2::int[])`,
    [siteId, [...assetIds]],
  );
  return rows.map((row) => row.asset_id);
}

export async function countThreadAttachmentsForAsset(siteId: number, assetId: number) {
  const { rows } = await getPool().query<{ count: string }>(
    `SELECT COUNT(*) AS count
     FROM phis.thread_message_assets link
     JOIN phis.thread_messages message ON message.id = link.message_id
     JOIN phis.threads thread ON thread.id = message.thread_id
     WHERE thread.site_id = $1 AND link.asset_id = $2`,
    [siteId, assetId],
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Records that a message was written out to another system, under that system's id for it.
 *
 * Only a message of a thread the provider reaches, and never an `Internal` one -- an Add-on is never
 * handed those, so it can have no business saying it exported one. True when recorded now, false when the
 * same message was already recorded for this provider: an event delivered twice finds its first export.
 */
export async function recordThreadMessageExport(input: {
  siteId: number;
  providerId: string;
  messageId: number;
  externalRef: string;
}) {
  const pool = getPool();
  const { rows } = await pool.query<{ thread_id: number; flags: number }>(
    `SELECT message.thread_id, message.flags
     FROM phis.thread_messages message
     JOIN phis.threads thread ON thread.id = message.thread_id
     WHERE message.id = $1 AND thread.site_id = $2`,
    [input.messageId, input.siteId],
  );
  const message = rows[0];
  if (
    !message
    || (message.flags & PhisThreadMessageFlag.Internal) !== 0
    || !await canReaderSeeThread(input.siteId, { kind: "provider", providerId: input.providerId }, message.thread_id)
  ) {
    throw new PhisThreadError("That message is not one this integration can reach.");
  }
  const existing = await findThreadMessageExport(input);
  if (existing != null) {
    return false;
  }
  const { rowCount } = await pool.query(
    `INSERT INTO phis.thread_message_refs (site_id, provider_id, external_id, message_id, flags)
     VALUES ($1, $2, $3, $4, ${PHIS_THREAD_MESSAGE_REF_EXPORTED})
     ON CONFLICT (site_id, provider_id, external_id) DO NOTHING`,
    [input.siteId, input.providerId, input.externalRef, input.messageId],
  );
  return (rowCount ?? 0) > 0;
}

/** The other system's id for a message this provider exported, or null. */
export async function findThreadMessageExport(input: { siteId: number; providerId: string; messageId: number }) {
  const { rows } = await getPool().query<{ external_id: string }>(
    `SELECT external_id
     FROM phis.thread_message_refs
     WHERE site_id = $1 AND provider_id = $2 AND message_id = $3
       AND (flags & ${PHIS_THREAD_MESSAGE_REF_EXPORTED}) <> 0
     LIMIT 1`,
    [input.siteId, input.providerId, input.messageId],
  );
  return rows[0]?.external_id ?? null;
}

/**
 * Changes a message this provider imported, as its source changed it.
 *
 * New text replaces the old and marks it `Edited`; `null` withdraws it -- the text is emptied and the
 * message stays, `Redacted`, so the conversation still reads around it. Only what this provider imported
 * under that reference: a person's message is never anybody else's to change. Other integrations linked to
 * the conversation hear `thread.message.updated`.
 */
export async function amendImportedThreadMessage(input: {
  siteId: number;
  providerId: string;
  externalRef: string;
  message: string | null;
}) {
  const changed = await withTransaction(async (client) => {
    const { rows } = await client.query<{ id: number; thread_id: number }>(
      `UPDATE phis.thread_messages message
       SET body_text = COALESCE($4, ''),
           body_markdown = NULL,
           flags = message.flags | CASE WHEN $4::text IS NULL
             THEN ${PhisThreadMessageFlag.Redacted} ELSE ${PhisThreadMessageFlag.Edited} END,
           updated_at = NOW()
       FROM phis.thread_message_refs ref
       WHERE ref.site_id = $1
         AND ref.provider_id = $2
         AND ref.external_id = $3
         AND (ref.flags & ${PHIS_THREAD_MESSAGE_REF_IMPORTED}) <> 0
         AND message.id = ref.message_id
       RETURNING message.id, message.thread_id`,
      [input.siteId, input.providerId, input.externalRef, input.message],
    );
    const message = rows[0];
    if (!message) {
      return false;
    }
    await enqueuePhisAddonThreadEventWithDb(client, {
      siteId: input.siteId,
      threadId: message.thread_id,
      event: PHIS_ADDON_EVENTS.threadMessageUpdated,
      payload: { messageId: message.id },
      exceptProviderId: input.providerId,
    });
    return true;
  });
  if (changed) {
    schedulePhisAddonEventDelivery(input.siteId);
  }
  return changed;
}

/** Whether this provider opened the thread as its own, with nobody behind it. */
export async function isThreadOwnedByProvider(siteId: number, threadId: number, providerId: string) {
  const { rows } = await getPool().query<{ owned: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM phis.threads WHERE site_id = $1 AND id = $2 AND owner_provider_id = $3
     ) AS owned`,
    [siteId, threadId, providerId],
  );
  return rows[0]?.owned === true;
}
