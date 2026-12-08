import { NextRequest, NextResponse } from "next/server";

import { findPhiTeamInvitationByTokenHash, PhiTeamInvitationState } from "@/db/team-invitations";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { requireSiteFromRequest } from "@/lib/site-context";
import { hashPhiTeamInvitationToken, readPhiTeamInvitationToken } from "@/lib/team-invitations";

export const dynamic = "force-dynamic";

/**
 * What an invitation link is about, for the page that accepts it (`/team-invitation?token=`), in the shape the
 * site UI's form preview reads: `{ ok: true, status: "open", preview: { team } }` while it can be accepted, else
 * `{ ok: false, code, error }` -- `invalid_token` (400), `invitation_unknown` (404), `expired` (410), `closed`
 * (409: accepted, decided, revoked, or its Team retired). Only the holder of the link asks it, and it says
 * nothing about any account.
 */
export async function GET(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const site = await requireSiteFromRequest(request);
  if (!site) return NextResponse.json({ error: "Missing site context." }, { status: 400 });
  const refuse = (code: string, status: number, error: string) => NextResponse.json({ ok: false, code, error }, { status });
  const token = readPhiTeamInvitationToken(request.nextUrl.searchParams.get("token"));
  if (!token) return refuse("invalid_token", 400, "The invitation link is invalid.");
  const invitation = await findPhiTeamInvitationByTokenHash(site.id, hashPhiTeamInvitationToken(token));
  if (!invitation) return refuse("invitation_unknown", 404, "The invitation link is invalid.");
  if (invitation.state !== PhiTeamInvitationState.Sent || invitation.groupRetired) {
    return refuse("closed", 409, "This invitation can no longer be accepted.");
  }
  if (invitation.expired) return refuse("expired", 410, "This invitation has expired.");
  return NextResponse.json({ ok: true, status: "open", preview: { team: invitation.groupName } });
}
