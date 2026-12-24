import { NextRequest, NextResponse } from "next/server";

import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import { findPhiGroupInvitationByTokenHash, PhiGroupInvitationState } from "@/db/team-invitations";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { resolveSiteFromHeaders } from "@/lib/site-context";
import {
  findPhiGroupInvitationMember,
  hashPhiGroupInvitationToken,
  isPhiGroupInvitationGroupInService,
  readPhiGroupInvitationToken,
} from "@/lib/team-invitations";

export const dynamic = "force-dynamic";

/**
 * What an invitation link is about, for the page that accepts it (`/team-invitation?token=`), in the shape the
 * site UI's form preview reads: `{ ok: true, status: "open", preview }` while it can be accepted, `preview` with
 * the one key of the group's kind (`{ team }`, `{ company }` or `{ project }`, each the group's name), else
 * `{ ok: false, code, error }` -- `invalid_token` (400), `invitation_unknown` (404), `expired` (410), `closed`
 * (409: accepted, decided, revoked, or its group not in service), and for a Company or Project
 * `account_required` (409: no account with the address on this Site; the invitation stays open). Only the
 * holder of the link asks it.
 */
export async function GET(request: NextRequest) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) return guardError;
  const site = await resolveSiteFromHeaders(request.headers);
  if (!site) return NextResponse.json({ error: "Missing site context." }, { status: 400 });
  const refuse = (code: string, status: number, error: string) => NextResponse.json({ ok: false, code, error }, { status });
  const token = readPhiGroupInvitationToken(request.nextUrl.searchParams.get("token"));
  if (!token) return refuse("invalid_token", 400, "The invitation link is invalid.");
  const invitation = await findPhiGroupInvitationByTokenHash(site.id, hashPhiGroupInvitationToken(token));
  if (!invitation) return refuse("invitation_unknown", 404, "The invitation link is invalid.");
  if (invitation.state !== PhiGroupInvitationState.Sent || !await isPhiGroupInvitationGroupInService(site.id, invitation)) {
    return refuse("closed", 409, "This invitation can no longer be accepted.");
  }
  if (invitation.expired) return refuse("expired", 410, "This invitation has expired.");
  if (invitation.groupKind !== PhiSiteGroupKind.Team
    && await findPhiGroupInvitationMember(site.id, invitation.email) === null) {
    return refuse("account_required", 409,
      "Register with the address this invitation was sent to, or add it to your account. Then open the link in the email again.");
  }
  const kind = invitation.groupKind === PhiSiteGroupKind.Team
    ? "team"
    : invitation.groupKind === PhiSiteGroupKind.Company ? "company" : "project";
  return NextResponse.json({ ok: true, status: "open", preview: { [kind]: invitation.groupName } });
}
