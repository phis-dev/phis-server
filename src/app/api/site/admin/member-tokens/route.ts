import { NextRequest, NextResponse } from "next/server";
import type { PhiSiteMemberTokenListAnswer } from "@phis/contracts/member-token";

import { listPhiSiteMemberTokensWithDb, revokePhiMemberTokenWithDb } from "@/db/user-site-tokens.mts";
import { getPool } from "@/lib/db";
import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

/** Every live member token of the Site, with whose it is. Admin, by session only: no token opens this route. */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const tokens = await listPhiSiteMemberTokensWithDb(getPool(), context.site.id);
  return NextResponse.json({ tokens } satisfies PhiSiteMemberTokenListAnswer);
}

/** Revokes any member's token of this Site (`?id=`). */
export async function DELETE(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const id = request.nextUrl.searchParams.get("id")?.trim();
  if (!id) return NextResponse.json({ error: "id is required." }, { status: 400 });
  const revoked = await revokePhiMemberTokenWithDb(getPool(), { siteId: context.site.id, id });
  if (!revoked) return NextResponse.json({ error: "Token not found." }, { status: 404 });
  logRuntimeEvent("info", "auth.member_token.revoked", {
    siteKey: context.site.key,
    userId: context.session.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { tokenId: id, ofUserId: revoked.userId },
  });
  return NextResponse.json({ ok: true });
}
