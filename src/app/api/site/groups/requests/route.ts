import { NextRequest, NextResponse } from "next/server";

import { listPhiTeamJoinRequests } from "@/db/team-invitations";
import { requireSiteMaintainerApiContext } from "@/lib/guards/site-admin-api";
import { parseStrictPositiveInt } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { decidePhiTeamJoinRequest } from "@/lib/team-invitations";

export const dynamic = "force-dynamic";

/*
 * Requests to join a Team (`PhiTeamJoinRequest`): an existing account that is not Staff on the Site accepted
 * an invitation. A Team's Manager admits Staff accounts only, so the Site's Maintainer or Admin decides --
 * they are who make an account Staff. `GET` lists the open ones, oldest first; `POST ?id=` with
 * `PhiTeamJoinRequestDecision` approves (the account becomes Staff and joins the Team at the invited level)
 * or declines. Nobody decides their own request.
 */
/** The Site's open join requests, oldest first: `{ requests: PhiTeamJoinRequest[] }`. Maintainer and Admin. */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteMaintainerApiContext(request);
  if (error) return error;
  return NextResponse.json({ requests: await listPhiTeamJoinRequests(context.site.id) });
}

/**
 * Decides one request, `?id=` with `PhiTeamJoinRequestDecision`: answers `{ id, state: "approved" | "declined" }`.
 * Approving makes the account Staff and puts it into the Team at the invited level. `403 self`,
 * `404 request_not_found`, `409 request_closed | group_retired`.
 */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteMaintainerApiContext(request);
  if (error) return error;
  const id = parseStrictPositiveInt(request.nextUrl.searchParams.get("id"));
  const body = await request.json().catch(() => null) as { decision?: unknown } | null;
  const decision = body?.decision;
  if (!id || (decision !== "approve" && decision !== "decline")) {
    return NextResponse.json({ error: "invalid_decision" }, { status: 400 });
  }
  const result = await decidePhiTeamJoinRequest({
    siteId: context.site.id,
    id,
    approve: decision === "approve",
    decidedByUserId: context.session.userId,
  });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  logRuntimeEvent("info", `site.groups.request.${result.state}`, {
    siteKey: context.site.key,
    userId: context.session.userId,
    meta: { invitationId: id },
  });
  return NextResponse.json({ id, state: result.state });
}
