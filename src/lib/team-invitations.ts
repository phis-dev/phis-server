import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { PhiBaseRole, PhiUserEmailSource } from "@phis/contracts/access";
import type {
  PhiGroupInvitationAcceptAnswer,
  PhiGroupInvitationInput,
} from "@phis/contracts/levels";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import { isPhiSiteStaff } from "@/db/ladder-grants.mts";
import { isPhiSiteMember } from "@/db/server-addon-owner.mts";
import {
  listDirectSiteGroupIdsForUser,
  readEffectiveGroupMembershipFlags,
  setLocalSiteGroupMembership,
  SiteGroupMembershipRefusedError,
} from "@/db/site-groups";
import {
  claimPhiGroupInvitationWithDb,
  createPhiGroupInvitation,
  decidePhiTeamJoinRequestWithDb,
  findPhiGroupInvitationByTokenHash,
  listPhiTeamJoinRequests,
  PhiGroupInvitationState,
} from "@/db/team-invitations";
import { ensureUserAccount, getUserAccountByEmail } from "@/db/user-accounts";
import {
  getUserSiteMembership,
  listPhiSiteUserIdsWithCoreRoles,
  upsertUserSiteMembership,
} from "@/db/user-site-memberships";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { readPhiSiteGroupAdministration } from "@/lib/addons/group-administration";
import { schedulePhisGroupRuleAnnouncement } from "@/lib/addons/event-trigger";
import { getPool, withTransaction } from "@/lib/db";
import { buildSiteLinkForLocale } from "@/lib/email";
import { getSiteMailConfig } from "@/lib/form-config";
import { normalizePhiEmail } from "@/lib/helpers/normalize";
import { logRuntimeEvent } from "@/lib/log";
import { notifyPhiPerson } from "@/lib/notifications/enqueue";
import { sendPhiPasswordSetupMail } from "@/lib/notifications/password-setup";
import { hashPassword } from "@/lib/password";
import { isSitePasswordMethodEnabled } from "@/lib/site-auth/password-method";

/**
 * Group invitations (AUTHORIZATION.md, "Group invitations").
 *
 * Whoever may invite into a group invites an address. Nothing about the address is looked up then, so the
 * inviter learns nothing and the answer is always "sent": accounts are the installation's, and whether one
 * exists is not the Site's to tell. The person accepts with the link.
 *
 * A Team: a new address becomes an account that is Staff on the Site and in the Team, and sets its password
 * through the existing reset flow; an existing account that is Staff joins; any other account's acceptance
 * becomes a request to the Site's Maintainer and Admin, who make it Staff and admit it, or not.
 *
 * A Company or a Project: the account with the address is a member at once. Acceptance creates no account and
 * no membership of the Site; whoever has none registers first, and the invitation stays open meanwhile.
 */

/** How long an invitation can be accepted: seven days, as the mail says. */
export const PHI_GROUP_INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Where the link in the mail leads: the site UI's page, reached through its catch-all. */
export const PHI_GROUP_INVITATION_PATH = "/team-invitation";

const TOKEN_PATTERN = /^[0-9a-f]{64}$/u;

export function readPhiGroupInvitationToken(value: unknown) {
  const token = typeof value === "string" ? value.trim().toLowerCase() : "";
  return TOKEN_PATTERN.test(token) ? token : null;
}

export function hashPhiGroupInvitationToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** Writes the invitation and queues its mail; the caller has checked who invites into which group. */
export async function sendPhiGroupInvitation(input: {
  site: { id: number; key: string; defaultLocale: string };
  group: { id: number; name: string; kind: number };
  invitation: PhiGroupInvitationInput;
  invitedByUserId: number;
}) {
  const email = normalizePhiEmail(input.invitation.email);
  const token = randomBytes(32).toString("hex");
  const invitation = await createPhiGroupInvitation({
    siteId: input.site.id,
    groupId: input.group.id,
    email,
    level: input.invitation.level,
    invitedByUserId: input.invitedByUserId,
    tokenHash: hashPhiGroupInvitationToken(token),
    ttlSeconds: PHI_GROUP_INVITATION_TTL_SECONDS,
  });
  const siteConfig = await getSiteMailConfig(input.site.id);
  const link = buildSiteLinkForLocale(siteConfig.publicBaseUrl, PHI_GROUP_INVITATION_PATH, input.site.defaultLocale, { token });
  // To the address, never to an account: the same mail whether or not one exists.
  const notificationId = await notifyPhiPerson({
    siteId: input.site.id,
    occasion: input.group.kind === PhiSiteGroupKind.Team ? "team_invitation" : "group_invitation",
    recipient: { address: email, locale: input.site.defaultLocale },
    params: { verificationUrl: link, teamName: input.group.name, recipientName: email },
  });
  logRuntimeEvent("info", "site.groups.invitation.sent", {
    siteKey: input.site.key,
    userId: input.invitedByUserId,
    meta: { groupId: input.group.id, invitationId: invitation.id, notificationId },
  });
  return invitation;
}

export type PhiGroupInvitationAcceptResult =
  | { ok: true; answer: PhiGroupInvitationAcceptAnswer }
  | { ok: false; status: 404 | 409 | 410; error: string };

type PhiGroupInvitationFound = NonNullable<Awaited<ReturnType<typeof findPhiGroupInvitationByTokenHash>>>;

/** Whether the group still takes whom an invitation brings: in service, its members the Site's to write. */
export async function isPhiGroupInvitationGroupInService(siteId: number, invitation: PhiGroupInvitationFound) {
  if (invitation.groupRetired) return false;
  const group = { providerId: invitation.groupProviderId, key: invitation.groupKey };
  return (await readPhiSiteGroupAdministration(siteId, group)).administeredHere;
}

/**
 * The account that may accept into a Company or a Project: one that has the address, any of its addresses,
 * and an enabled membership of this Site; null where there is none.
 */
export async function findPhiGroupInvitationMember(siteId: number, email: string) {
  const account = await getUserAccountByEmail(email);
  return account && await isPhiSiteMember(getPool(), siteId, account.id) ? account.id : null;
}

/**
 * Accepts into a Company or a Project: the claim and the membership in one transaction. Somebody already in
 * the group directly keeps their level; somebody who only reaches it through a member group gets a row of
 * their own, under the group's provider.
 */
async function acceptPhiMemberInvitation(
  site: { id: number; key: string },
  invitation: PhiGroupInvitationFound,
): Promise<PhiGroupInvitationAcceptResult> {
  if (!await isPhiGroupInvitationGroupInService(site.id, invitation)) {
    return { ok: false, status: 409, error: "group_retired" };
  }
  const userId = await findPhiGroupInvitationMember(site.id, invitation.email);
  if (userId === null) return { ok: false, status: 409, error: "account_required" };
  const direct = (await listDirectSiteGroupIdsForUser(site.id, userId)).has(invitation.groupId);
  try {
    const claimed = await withTransaction(async (client) => {
      const taken = await claimPhiGroupInvitationWithDb(client, {
        id: invitation.id, userId, state: PhiGroupInvitationState.Joined,
      });
      if (taken && !direct) {
        await setLocalSiteGroupMembership({
          siteId: site.id, groupId: invitation.groupId, userId, membershipFlags: invitation.level,
          providerId: invitation.groupProviderId,
        }, client);
      }
      return taken;
    });
    if (!claimed) return { ok: false, status: 409, error: "invitation_used" };
    schedulePhisGroupRuleAnnouncement(site.id);
  } catch (error) {
    if (error instanceof SiteGroupMembershipRefusedError) return { ok: false, status: 409, error: "group_retired" };
    throw error;
  }
  logRuntimeEvent("info", "site.groups.invitation.joined", {
    siteKey: site.key,
    userId,
    meta: { groupId: invitation.groupId, invitationId: invitation.id },
  });
  return { ok: true, answer: { outcome: "joined", groupId: invitation.groupId } };
}

/**
 * Accepts the invitation a token names; what that means is the group's kind's. For a Team the order matters:
 * the account is made first (an address without one gets one, Staff on the Site), then the invitation is
 * claimed and the membership written in one transaction, so a token is used once and a Team never takes
 * somebody whose invitation another acceptance took.
 */
export async function acceptPhiGroupInvitation(input: {
  site: { id: number; key: string; defaultLocale: string };
  token: string;
}): Promise<PhiGroupInvitationAcceptResult> {
  const { site } = input;
  const invitation = await findPhiGroupInvitationByTokenHash(site.id, hashPhiGroupInvitationToken(input.token));
  if (!invitation) return { ok: false, status: 404, error: "invitation_unknown" };
  if (invitation.state === PhiGroupInvitationState.Revoked) return { ok: false, status: 409, error: "invitation_revoked" };
  if (invitation.state !== PhiGroupInvitationState.Sent) return { ok: false, status: 409, error: "invitation_used" };
  if (invitation.expired) return { ok: false, status: 410, error: "invitation_expired" };
  if (invitation.groupKind !== PhiSiteGroupKind.Team) return acceptPhiMemberInvitation(site, invitation);
  if (invitation.groupRetired) return { ok: false, status: 409, error: "group_retired" };

  let userId = (await getUserAccountByEmail(invitation.email))?.id ?? null;
  let created = false;
  if (userId === null) {
    try {
      const account = await ensureUserAccount({
        email: invitation.email,
        siteId: site.id,
        // Entered by the Team's administration; the person confirmed it by following the link to it.
        emailSource: PhiUserEmailSource.Admin,
        // Never usable: the person sets a password through the reset mail sent below.
        passwordHash: await hashPassword(randomBytes(32).toString("hex")),
        preferredLocale: null,
        flags: PhiUserAccountFlag.MustChangePassword,
        reuseExisting: false,
      });
      userId = account.id;
      created = true;
      await upsertUserSiteMembership({ userId, siteId: site.id, coreRoleFlags: PhiBaseRole.Staff });
    } catch (error) {
      // Somebody registered the address in the meantime: then it is an existing account like any other.
      if (!(error instanceof Error && error.message === "ACCOUNT_EXISTS")) throw error;
      userId = (await getUserAccountByEmail(invitation.email))?.id ?? null;
      if (userId === null) throw error;
    }
  }

  const staff = await isPhiSiteStaff(getPool(), site.id, userId);
  // Somebody already in the Team keeps their level: an invitation never changes anyone's standing in it.
  const current = staff ? await readEffectiveGroupMembershipFlags(site.id, invitation.groupId, userId) : 0;
  const acceptedUserId = userId;
  try {
    const claimed = await withTransaction(async (client) => {
      const taken = await claimPhiGroupInvitationWithDb(client, {
        id: invitation.id,
        userId: acceptedUserId,
        state: staff ? PhiGroupInvitationState.Joined : PhiGroupInvitationState.Requested,
      });
      if (taken && staff && current === 0) {
        await setLocalSiteGroupMembership({
          siteId: site.id, groupId: invitation.groupId, userId: acceptedUserId, membershipFlags: invitation.level,
        }, client);
      }
      return taken;
    });
    if (!claimed) return { ok: false, status: 409, error: "invitation_used" };
    // What a group rule gives a new member is written with the membership; its event after the commit.
    schedulePhisGroupRuleAnnouncement(site.id);
  } catch (error) {
    if (error instanceof SiteGroupMembershipRefusedError) return { ok: false, status: 409, error: "group_retired" };
    throw error;
  }

  logRuntimeEvent("info", staff ? "site.groups.invitation.joined" : "site.groups.invitation.requested", {
    siteKey: site.key,
    userId: acceptedUserId,
    meta: { groupId: invitation.groupId, invitationId: invitation.id, accountCreated: created },
  });

  if (created && await isSitePasswordMethodEnabled(site.id)) {
    await sendPhiPasswordSetupMail({ site, userId: acceptedUserId, locale: site.defaultLocale });
  }
  if (!staff) {
    await noticePhiTeamJoinRequest(site.id, invitation.id, invitation.groupName);
    return { ok: true, answer: { outcome: "requested" } };
  }
  return { ok: true, answer: { outcome: "joined", groupId: invitation.groupId } };
}

/** Tells the Site's Admins and Maintainers that a request waits (`team_join_requested`), queued. */
async function noticePhiTeamJoinRequest(siteId: number, invitationId: number, teamName: string) {
  const deciders = await listPhiSiteUserIdsWithCoreRoles(siteId, PhiBaseRole.Admin | PhiBaseRole.Maintainer);
  for (const userId of deciders) {
    await notifyPhiPerson({
      siteId,
      occasion: "team_join_requested",
      recipient: { userId },
      params: { teamName },
      dedupeKey: `team_join_requested:${invitationId}:${userId}`,
      immediate: false,
    });
  }
}

export type PhiTeamJoinDecisionResult =
  | { ok: true; state: "approved" | "declined" }
  | { ok: false; status: 403 | 404 | 409; error: string };

/**
 * Decides an open join request. Approving makes the account Staff on the Site (a membership is made where it
 * has none) and puts it into the Team at the invited level, in one transaction with the decision. Nobody
 * decides their own request.
 */
export async function decidePhiTeamJoinRequest(input: {
  siteId: number;
  id: number;
  approve: boolean;
  decidedByUserId: number;
}): Promise<PhiTeamJoinDecisionResult> {
  const request = (await listPhiTeamJoinRequests(input.siteId, input.id))[0];
  if (!request) return { ok: false, status: 404, error: "request_not_found" };
  if (request.userId === input.decidedByUserId) return { ok: false, status: 403, error: "self" };
  const membership = input.approve ? await getUserSiteMembership(request.userId, input.siteId) : null;
  try {
    const decided = await withTransaction(async (client) => {
      if (!await decidePhiTeamJoinRequestWithDb(client, input)) return false;
      if (input.approve) {
        await upsertUserSiteMembership({
          userId: request.userId,
          siteId: input.siteId,
          // Every Core role gives Staff already (an Admin holds every role): the bit is added only to somebody with none.
          coreRoleFlags: (membership?.coreRoleFlags ?? 0) !== 0
            ? membership!.coreRoleFlags
            : PhiBaseRole.Staff,
        }, client);
        await setLocalSiteGroupMembership({
          siteId: input.siteId, groupId: request.groupId, userId: request.userId, membershipFlags: request.level,
        }, client);
      }
      return true;
    });
    if (!decided) return { ok: false, status: 409, error: "request_closed" };
    if (input.approve) schedulePhisGroupRuleAnnouncement(input.siteId);
  } catch (error) {
    if (error instanceof SiteGroupMembershipRefusedError) return { ok: false, status: 409, error: "group_retired" };
    throw error;
  }
  return { ok: true, state: input.approve ? "approved" : "declined" };
}
