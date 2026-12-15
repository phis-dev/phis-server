import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { PhiBaseRole, PhiUserEmailSource } from "@phis/contracts/access";
import type {
  PhiTeamInvitationAcceptAnswer,
  PhiTeamInvitationInput,
} from "@phis/contracts/levels";

import { isPhiSiteStaff } from "@/db/ladder-grants.mts";
import {
  readEffectiveGroupMembershipFlags,
  setLocalSiteGroupMembership,
  SiteGroupMembershipRefusedError,
} from "@/db/site-groups";
import {
  claimPhiTeamInvitationWithDb,
  createPhiTeamInvitation,
  decidePhiTeamJoinRequestWithDb,
  findPhiTeamInvitationByTokenHash,
  listPhiTeamJoinRequests,
  PhiTeamInvitationState,
} from "@/db/team-invitations";
import { ensureUserAccount, getUserAccountByEmail } from "@/db/user-accounts";
import {
  getUserSiteMembership,
  listPhiSiteUserIdsWithCoreRoles,
  upsertUserSiteMembership,
} from "@/db/user-site-memberships";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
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
 * Team invitations (AUTHORIZATION.md, "Team invitations").
 *
 * A Team's Manager or the Admin invites an address. Nothing about the address is looked up then, so the
 * inviter learns nothing and the answer is always "sent": accounts are the installation's, and whether one
 * exists is not the Site's to tell. The person accepts with the link: a new address becomes an account that
 * is Staff on the Site and in the Team, and sets its password through the existing reset flow; an existing
 * account that is Staff joins; any other account's acceptance becomes a request to the Site's Maintainer and
 * Admin, who make it Staff and admit it, or not.
 */

/** How long an invitation can be accepted: seven days, as the mail says. */
export const PHI_TEAM_INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Where the link in the mail leads: the site UI's page, reached through its catch-all. */
export const PHI_TEAM_INVITATION_PATH = "/team-invitation";

const TOKEN_PATTERN = /^[0-9a-f]{64}$/u;

export function readPhiTeamInvitationToken(value: unknown) {
  const token = typeof value === "string" ? value.trim().toLowerCase() : "";
  return TOKEN_PATTERN.test(token) ? token : null;
}

export function hashPhiTeamInvitationToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** Writes the invitation and queues its mail; the caller has checked who invites into which Team. */
export async function sendPhiTeamInvitation(input: {
  site: { id: number; key: string; defaultLocale: string };
  team: { id: number; name: string };
  invitation: PhiTeamInvitationInput;
  invitedByUserId: number;
}) {
  const email = normalizePhiEmail(input.invitation.email);
  const token = randomBytes(32).toString("hex");
  const invitation = await createPhiTeamInvitation({
    siteId: input.site.id,
    groupId: input.team.id,
    email,
    level: input.invitation.level,
    invitedByUserId: input.invitedByUserId,
    tokenHash: hashPhiTeamInvitationToken(token),
    ttlSeconds: PHI_TEAM_INVITATION_TTL_SECONDS,
  });
  const siteConfig = await getSiteMailConfig(input.site.id);
  const link = buildSiteLinkForLocale(siteConfig.publicBaseUrl, PHI_TEAM_INVITATION_PATH, input.site.defaultLocale, { token });
  // To the address, never to an account: the same mail whether or not one exists.
  const notificationId = await notifyPhiPerson({
    siteId: input.site.id,
    occasion: "team_invitation",
    recipient: { address: email, locale: input.site.defaultLocale },
    params: { verificationUrl: link, teamName: input.team.name, recipientName: email },
  });
  logRuntimeEvent("info", "site.groups.invitation.sent", {
    siteKey: input.site.key,
    userId: input.invitedByUserId,
    meta: { groupId: input.team.id, invitationId: invitation.id, notificationId },
  });
  return invitation;
}

export type PhiTeamInvitationAcceptResult =
  | { ok: true; answer: PhiTeamInvitationAcceptAnswer }
  | { ok: false; status: 404 | 409 | 410; error: string };

/**
 * Accepts the invitation a token names. Order matters: the account is made first (an address without one
 * gets one, Staff on the Site), then the invitation is claimed and the membership written in one
 * transaction, so a token is used once and a Team never takes somebody whose invitation another acceptance
 * took.
 */
export async function acceptPhiTeamInvitation(input: {
  site: { id: number; key: string; defaultLocale: string };
  token: string;
}): Promise<PhiTeamInvitationAcceptResult> {
  const { site } = input;
  const invitation = await findPhiTeamInvitationByTokenHash(site.id, hashPhiTeamInvitationToken(input.token));
  if (!invitation) return { ok: false, status: 404, error: "invitation_unknown" };
  if (invitation.state === PhiTeamInvitationState.Revoked) return { ok: false, status: 409, error: "invitation_revoked" };
  if (invitation.state !== PhiTeamInvitationState.Sent) return { ok: false, status: 409, error: "invitation_used" };
  if (invitation.expired) return { ok: false, status: 410, error: "invitation_expired" };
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
      const taken = await claimPhiTeamInvitationWithDb(client, {
        id: invitation.id,
        userId: acceptedUserId,
        state: staff ? PhiTeamInvitationState.Joined : PhiTeamInvitationState.Requested,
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
          // An Admin holds every role already, Staff included: the bit would be a second role next to Admin.
          coreRoleFlags: ((membership?.coreRoleFlags ?? 0) & PhiBaseRole.Admin) !== 0
            ? membership!.coreRoleFlags
            : (membership?.coreRoleFlags ?? 0) | PhiBaseRole.Staff,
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
