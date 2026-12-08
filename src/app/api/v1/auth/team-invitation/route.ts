import { NextRequest, NextResponse } from "next/server";

import { findPhiTeamInvitationByTokenHash, PhiTeamInvitationState } from "@/db/team-invitations";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { requireSiteFromRequest } from "@/lib/site-context";
import { hashPhiTeamInvitationToken, readPhiTeamInvitationToken } from "@/lib/team-invitations";

export const dynamic = "force-dynamic";

/**
 * What an invitation link is about, for the page that accepts it (`/team-invitation?token=`): `{ invitation:
 * { groupName, level, state: "open" | "expired" | "closed", expiresAt } }`. Only the holder of the link asks
 * it, and it says nothing about any account. `404 invitation_unknown` for a token that is no invitation here.
 */
export async function GET(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const site = await requireSiteFromRequest(request);
  if (!site) return NextResponse.json({ error: "Missing site context." }, { status: 400 });
  const token = readPhiTeamInvitationToken(request.nextUrl.searchParams.get("token"));
  if (!token) return NextResponse.json({ error: "invalid_token" }, { status: 400 });
  const invitation = await findPhiTeamInvitationByTokenHash(site.id, hashPhiTeamInvitationToken(token));
  if (!invitation) return NextResponse.json({ error: "invitation_unknown" }, { status: 404 });
  const state = invitation.state !== PhiTeamInvitationState.Sent || invitation.groupRetired
    ? "closed"
    : invitation.expired ? "expired" : "open";
  return NextResponse.json({
    invitation: { groupName: invitation.groupName, level: invitation.level, state, expiresAt: invitation.expiresAt },
  });
}
