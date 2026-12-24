import { NextRequest, NextResponse } from "next/server";
import { PHIS_MEMBER_TOKEN_HEADER } from "@phis/contracts/http";
import type { PhiMemberTokenSelf } from "@phis/contracts/member-token";

import { revokePhiMemberTokenWithDb } from "@/db/user-site-tokens.mts";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { getPool } from "@/lib/db";
import { logRuntimeEvent } from "@/lib/log";
import { resolvePhiMemberTokenRequest } from "@/lib/member-token/request";
import { buildPhisRoleTags } from "@/lib/site-members";

export const dynamic = "force-dynamic";

/** The token a request carries, resolved: any live one, whatever its scope. 400 where it carries none. */
async function requireOwnToken(request: NextRequest) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return { site: null, actor: null, error };
  if (request.headers.get(PHIS_MEMBER_TOKEN_HEADER) === null) {
    return { site: null, actor: null, error: NextResponse.json({ error: "A member token is required." }, { status: 400 }) };
  }
  const resolved = await resolvePhiMemberTokenRequest(request, site);
  return resolved.response
    ? { site: null, actor: null, error: resolved.response }
    : { site, actor: resolved.actor, error: null };
}

/** What a token is and whose (`PhiMemberTokenSelf`). */
export async function GET(request: NextRequest) {
  const { site, actor, error } = await requireOwnToken(request);
  if (error) return error;
  return NextResponse.json({
    site: site.key,
    userId: actor.session.userId,
    email: actor.email,
    roleTags: buildPhisRoleTags(actor.coreRoleFlags),
    view: actor.token,
  } satisfies PhiMemberTokenSelf);
}

/** The token revokes itself. */
export async function DELETE(request: NextRequest) {
  const { site, actor, error } = await requireOwnToken(request);
  if (error) return error;
  await revokePhiMemberTokenWithDb(getPool(), { siteId: site.id, id: actor.token.id, userId: actor.session.userId });
  logRuntimeEvent("info", "auth.member_token.revoked", {
    siteKey: site.key,
    userId: actor.session.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { tokenId: actor.token.id },
  });
  return NextResponse.json({ ok: true });
}
