import "server-only";

import { PhiBaseRole } from "@phis/contracts/access";

import { PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import { phiEffectiveMembershipSql } from "@/lib/effective-membership";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";

/*
 * Which tickets a Support reader reaches.
 *
 * The Support routes let a Supporter in at all; this says which tickets once they are in. A Supporter works
 * the queues they sit in -- their group is the queue's group -- and a ticket of another queue is not theirs
 * to read, move or answer: listing it beside their own only offered work they could not take. An Admin or
 * a Maintainer reaches every queue, as they reach every Staff member in a conversation. A ticket with no
 * queue is in triage, and triage is everybody's until somebody routes it.
 *
 * One rule for every route that names a ticket, so the listing and the ticket behind a row cannot disagree:
 * a ticket out of reach answers as one that does not exist.
 *
 * Within reach, the reader's level in the queue's group says what they may do (a queue is a Team): Member
 * reads, Editor works the ticket -- changes it, takes or moves it, forwards or links it, adds tasks, answers in
 * its conversation -- and the queue's Manager also renames the queue. A ticket in triage is worked with the
 * Supporter role as before (`SUPPORT_TRIAGE_QUEUE_LEVEL`), and an Admin or a Maintainer holds every queue at
 * Manager.
 */
export type SupportTicketReach = { all: true } | { all: false; userId: number };

/** The reach of the reader a Support route was entered by. */
export function readSupportTicketReach(context: {
  session: { userId: number } | null;
  siteRole: { roleClaims: readonly { providerId: string; flags: number }[] } | null;
} | null): SupportTicketReach {
  const coreFlags = context?.siteRole?.roleClaims
    .find((claim) => claim.providerId === PHI_CORE_ROLE_PROVIDER_ID)?.flags ?? 0;
  const userId = context?.session?.userId ?? null;
  if ((coreFlags & (PhiBaseRole.Admin | PhiBaseRole.Maintainer)) !== 0 || userId == null) {
    return { all: true };
  }
  return { all: false, userId };
}

/**
 * The condition a ticket row `alias` meets within the reach, with the reader's id at `$userParam` and the
 * providers that count on the Site at `$providersParam` (`readPhiMembershipProviderIds`); `null` where the
 * reach is everything and nothing needs saying, neither parameter included.
 */
export function supportTicketReachSql(alias: string, userParam: string, reach: SupportTicketReach, providersParam: string) {
  if (reach.all) return null;
  return `(${alias}.queue_id IS NULL OR EXISTS (
    SELECT 1
    FROM phis.support_queues reach_queue
    JOIN phis.site_groups reach_group ON reach_group.id = reach_queue.group_id
    JOIN phis.site_group_members reach_member
      ON reach_member.group_id = reach_queue.group_id
     AND reach_member.site_id = reach_queue.site_id
    WHERE reach_queue.id = ${alias}.queue_id
      AND reach_member.user_id = ${userParam}
      AND ${phiEffectiveMembershipSql("reach_member", "reach_group", providersParam)}
  ))`;
}

/** The level a ticket without a queue is worked at: triage is every Supporter's, as it always was. */
export const SUPPORT_TRIAGE_QUEUE_LEVEL = PhiGroupMembershipFlags.Editor;

/** The level a Support reader works a ticket at, from Editor on (`SupportTicketReach` comment). */
export const SUPPORT_WORKING_QUEUE_LEVEL = PhiGroupMembershipFlags.Editor;

/**
 * The reader's level in a queue's group as SQL: the union of their valid memberships while the group is in
 * service, NULL for none. `queueIdSql` names the queue.
 */
export function supportQueueLevelSql(queueIdSql: string, userParam: string, providersParam: string) {
  return `(SELECT bit_or(level_member.membership_flags)::int
    FROM phis.support_queues level_queue
    JOIN phis.site_groups level_group ON level_group.id = level_queue.group_id
    JOIN phis.site_group_members level_member
      ON level_member.group_id = level_queue.group_id
     AND level_member.site_id = level_queue.site_id
    WHERE level_queue.id = ${queueIdSql}
      AND level_member.user_id = ${userParam}
      AND ${phiEffectiveMembershipSql("level_member", "level_group", providersParam)})`;
}

/**
 * The reader's level on a ticket row `alias` as SQL (`queueLevel`): Manager for everything-reach, the triage
 * level for a ticket without a queue, else their level in the queue's group.
 */
export function supportTicketQueueLevelSql(
  alias: string,
  userParam: string,
  reach: SupportTicketReach,
  providersParam: string,
) {
  if (reach.all) return `${PhiGroupMembershipFlags.Manager}`;
  return `(CASE WHEN ${alias}.queue_id IS NULL THEN ${SUPPORT_TRIAGE_QUEUE_LEVEL}
    ELSE ${supportQueueLevelSql(`${alias}.queue_id`, userParam, providersParam)} END)`;
}
