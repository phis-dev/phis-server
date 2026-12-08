import { NextRequest, NextResponse } from "next/server";

import { readPhiTeamInvitationInput } from "@phis/contracts/levels";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import { getSiteGroupById } from "@/db/site-groups";
import {
  getPhiTeamInvitation,
  listPhiTeamInvitations,
  phiTeamInvitationStateName,
  revokePhiTeamInvitation,
} from "@/db/team-invitations";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import { requireSiteGroupManagerApiContext, type SiteGroupApiContext } from "@/lib/guards/site-group-api";
import { parseStrictPositiveInt } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { sendPhiTeamInvitation } from "@/lib/team-invitations";

export const dynamic = "force-dynamic";

/*
 * Invitations into a Team, by e-mail address (AUTHORIZATION.md, "Team invitations"): the Admin's and the
 * Team Manager's, never a Maintainer's by that role alone (a Team's members are not theirs).
 *
 * `POST` `PhiTeamInvitationInput` answers `{ status: "sent" }` whatever the address is: nothing about it is
 * looked up, so nobody learns from it who has an account. `GET ?groupId=` lists the Team's invitations, newest
 * first; `DELETE ?groupId=&id=` withdraws one nobody has accepted yet.
 */

async function requireTeamInviter(request: NextRequest, groupId: number) {
  const guarded = await requireSiteGroupManagerApiContext(request, groupId);
  if (guarded.error) return { error: guarded.error, context: null } as const;
  const context = guarded.context as SiteGroupApiContext;
  if (context.authority.kind === null) {
    return { error: NextResponse.json({ error: "group_not_found" }, { status: 404 }), context: null } as const;
  }
  if (context.authority.kind !== PhiSiteGroupKind.Team) {
    return { error: NextResponse.json({ error: "not_a_team" }, { status: 409 }), context: null } as const;
  }
  const manager = (context.authority.ownFlags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager;
  if (!context.authority.admin && !manager) {
    return {
      error: NextResponse.json({
        error: "not_permitted",
        message: "A Team's invitations are the admin's and the Team Manager's.",
      }, { status: 403 }),
      context: null,
    } as const;
  }
  return { error: null, context } as const;
}

/**
 * A Team's invitations, newest first: `{ invitations: [{ id, email, level, state, invitedByUserId, createdAt,
 * expiresAt }] }`, `state` one of `sent`, `joined`, `requested`, `approved`, `declined`, `revoked`, `expired`.
 * The Admin and the Team's Manager.
 */
export async function GET(request: NextRequest) {
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  if (!groupId) return NextResponse.json({ error: "groupId is required." }, { status: 400 });
  const { error, context } = await requireTeamInviter(request, groupId);
  if (error) return error;
  const invitations = await listPhiTeamInvitations(context.site!.id, groupId);
  return NextResponse.json({
    invitations: invitations.map((invitation) => ({
      id: invitation.id,
      email: invitation.email,
      level: invitation.level,
      state: phiTeamInvitationStateName(invitation),
      invitedByUserId: invitation.invitedByUserId,
      createdAt: invitation.createdAt,
      expiresAt: invitation.expiresAt,
    })),
  });
}

/**
 * Invites an address into a Team (`PhiTeamInvitationInput`, level up to Editor) and sends `team_invitation`;
 * always answers `{ status: "sent" }`. The Admin and the Team's Manager. `400 invalid_invitation`,
 * `409 not_a_team | group_retired`.
 */
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null) as unknown;
  const read = readPhiTeamInvitationInput(body);
  if (!read.input) return NextResponse.json({ error: "invalid_invitation", issues: read.issues }, { status: 400 });
  const { error, context } = await requireTeamInviter(request, read.input.groupId);
  if (error) return error;
  const team = await getSiteGroupById(context.site!.id, read.input.groupId);
  if (!team) return NextResponse.json({ error: "group_not_found" }, { status: 404 });
  if (team.retiredAt != null) return NextResponse.json({ error: "group_retired" }, { status: 409 });
  await sendPhiTeamInvitation({
    site: context.site!,
    team: { id: team.id, name: team.name },
    invitation: read.input,
    invitedByUserId: context.session!.userId,
  });
  return NextResponse.json({ status: "sent" });
}

/** Withdraws an open invitation of the Team named: `?groupId=&id=` answers `{ id, state: "revoked" }`; `409 invitation_closed`. */
export async function DELETE(request: NextRequest) {
  const groupId = parseStrictPositiveInt(request.nextUrl.searchParams.get("groupId"));
  const id = parseStrictPositiveInt(request.nextUrl.searchParams.get("id"));
  if (!groupId || !id) return NextResponse.json({ error: "groupId and id are required." }, { status: 400 });
  const { error, context } = await requireTeamInviter(request, groupId);
  if (error) return error;
  // The invitation has to be this Team's: the Team's administration is what was checked.
  const invitation = await getPhiTeamInvitation(context.site!.id, id);
  if (!invitation || invitation.groupId !== groupId) {
    return NextResponse.json({ error: "invitation_not_found" }, { status: 404 });
  }
  if (!await revokePhiTeamInvitation(context.site!.id, id)) {
    return NextResponse.json({ error: "invitation_closed" }, { status: 409 });
  }
  logRuntimeEvent("info", "site.groups.invitation.revoked", {
    siteKey: context.site!.key,
    userId: context.session!.userId,
    meta: { groupId, invitationId: id },
  });
  return NextResponse.json({ id, state: "revoked" });
}
