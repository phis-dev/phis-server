import { NextRequest, NextResponse } from "next/server";

import { readPhiGroupInvitationInput } from "@phis/contracts/levels";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import { getSiteGroupById } from "@/db/site-groups";
import {
  getPhiGroupInvitation,
  listPhiGroupInvitations,
  phiGroupInvitationStateName,
  revokePhiGroupInvitation,
} from "@/db/team-invitations";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import { requireSiteGroupManagerApiContext, type SiteGroupApiContext } from "@/lib/guards/site-group-api";
import { normalizePhiEmail } from "@/lib/helpers/normalize";
import { parseStrictPositiveInt } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { checkRateLimit } from "@/lib/rate-limit";
import { sendPhiGroupInvitation } from "@/lib/team-invitations";
import { guardPhiTransportKey } from "@/lib/api-v1-guard";

export const dynamic = "force-dynamic";

/*
 * Invitations into a group, by e-mail address (AUTHORIZATION.md, "Group invitations"). A Team's are the
 * Admin's and the Team Manager's, never a Maintainer's by that role alone (a Team's members are not theirs). A
 * Company's or Project's are Maintainer's and Admin's, its Manager's, and those of whoever an Add-on's group is
 * delegated to. Only a group whose members the Site writes takes them.
 *
 * `POST` `PhiGroupInvitationInput` answers `{ status: "sent" }` whatever the address is: nothing about it is
 * looked up, so nobody learns from it who has an account. `GET ?groupId=` lists the group's invitations,
 * newest first; `DELETE ?groupId=&id=` withdraws one nobody has accepted yet.
 */

/** Invitations one account may send on one Site in an hour, over every group. */
const INVITATIONS_PER_INVITER_PER_HOUR = 20;
/** Invitations one group may send one address in a day, whoever sends them. */
const INVITATIONS_PER_ADDRESS_PER_DAY = 3;

async function requireGroupInviter(request: NextRequest, groupId: number) {
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return { error: guarded.error, context: null } as const;
  const context = guarded.context as SiteGroupApiContext;
  if (context.authority.kind === null) {
    return { error: NextResponse.json({ error: "group_not_found" }, { status: 404 }), context: null } as const;
  }
  // The guard admits a Company's or Project's inviters; a Team is narrower: not the Maintainer.
  const manager = (context.authority.ownFlags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager;
  if (context.authority.kind === PhiSiteGroupKind.Team && !context.authority.admin && !manager) {
    return {
      error: NextResponse.json({
        error: "not_permitted",
        message: "A Team's invitations are the admin's and the Team Manager's.",
      }, { status: 403 }),
      context: null,
    } as const;
  }
  if (!context.authority.administeredHere) {
    return {
      error: NextResponse.json({
        error: "membership_refused",
        message: context.authority.membersWrittenElsewhere ?? "This group's members are not written here.",
      }, { status: 409 }),
      context: null,
    } as const;
  }
  return { error: null, context } as const;
}

/** Seconds until another invitation may be sent, or null. */
async function checkInvitationLimits(siteId: number, userId: number, groupId: number, email: string) {
  // The inviter's limit first: a refused inviter does not use up what the address may still be sent.
  return await checkRateLimit(`group-invitation:inviter:${siteId}:${userId}`, INVITATIONS_PER_INVITER_PER_HOUR, 3_600_000)
    ?? await checkRateLimit(
      `group-invitation:address:${siteId}:${groupId}:${normalizePhiEmail(email)}`, INVITATIONS_PER_ADDRESS_PER_DAY, 86_400_000,
    );
}

/**
 * A group's invitations, newest first: `{ invitations: [{ id, email, level, state, invitedByUserId, createdAt,
 * expiresAt }] }`, `state` one of `sent`, `joined`, `requested`, `approved`, `declined`, `revoked`, `expired`.
 * A Company or Project never has `requested`, `approved` or `declined`. Who may invite may list.
 * `409 membership_refused`.
 */
export async function GET(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  if (!groupId) return NextResponse.json({ error: "groupId is required." }, { status: 400 });
  const { error, context } = await requireGroupInviter(request, groupId);
  if (error) return error;
  const invitations = await listPhiGroupInvitations(context.site.id, groupId);
  return NextResponse.json({
    invitations: invitations.map((invitation) => ({
      id: invitation.id,
      email: invitation.email,
      level: invitation.level,
      state: phiGroupInvitationStateName(invitation),
      invitedByUserId: invitation.invitedByUserId,
      createdAt: invitation.createdAt,
      expiresAt: invitation.expiresAt,
    })),
  });
}

/**
 * Invites an address into a group (`PhiGroupInvitationInput`, level up to Editor) and sends `team_invitation`
 * for a Team, `group_invitation` otherwise; always answers `{ status: "sent" }`. For a Team: the Admin and its
 * Manager; for a Company or Project: its Manager, a delegate, Maintainer and Admin.
 * `400 invalid_invitation`, `409 membership_refused | group_retired`, `429 too_many_invitations` with
 * `Retry-After` (20 an hour per inviter, 3 a day per group and address).
 */
export async function POST(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const body = await request.json().catch(() => null) as unknown;
  const read = readPhiGroupInvitationInput(body);
  if (!read.input) return NextResponse.json({ error: "invalid_invitation", issues: read.issues }, { status: 400 });
  const { error, context } = await requireGroupInviter(request, read.input.groupId);
  if (error) return error;
  const group = await getSiteGroupById(context.site.id, read.input.groupId);
  if (!group) return NextResponse.json({ error: "group_not_found" }, { status: 404 });
  if (group.retiredAt != null) return NextResponse.json({ error: "group_retired" }, { status: 409 });
  const retryAfter = await checkInvitationLimits(context.site.id, context.session.userId, group.id, read.input.email);
  if (retryAfter !== null) {
    return NextResponse.json(
      { error: "too_many_invitations", message: "Too many invitations. Try again later." },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }
  await sendPhiGroupInvitation({
    site: context.site,
    group: { id: group.id, name: group.name, kind: group.kind },
    invitation: read.input,
    invitedByUserId: context.session.userId,
  });
  return NextResponse.json({ status: "sent" });
}

/** Withdraws an open invitation of the group named: `?groupId=&id=` answers `{ id, state: "revoked" }`; `409 invitation_closed`. */
export async function DELETE(request: NextRequest) {
  const unkeyed = await guardPhiTransportKey(request);
  if (unkeyed) return unkeyed;
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  const id = parseStrictPositiveInt(request.nextUrl.searchParams.get("id"));
  if (!groupId || !id) return NextResponse.json({ error: "groupId and id are required." }, { status: 400 });
  const { error, context } = await requireGroupInviter(request, groupId);
  if (error) return error;
  // The invitation has to be this group's: that group's administration is what was checked.
  const invitation = await getPhiGroupInvitation(context.site.id, id);
  if (!invitation || invitation.groupId !== groupId) {
    return NextResponse.json({ error: "invitation_not_found" }, { status: 404 });
  }
  if (!await revokePhiGroupInvitation(context.site.id, id)) {
    return NextResponse.json({ error: "invitation_closed" }, { status: 409 });
  }
  logRuntimeEvent("info", "site.groups.invitation.revoked", {
    siteKey: context.site.key,
    userId: context.session.userId,
    meta: { groupId, invitationId: id },
  });
  return NextResponse.json({ id, state: "revoked" });
}
