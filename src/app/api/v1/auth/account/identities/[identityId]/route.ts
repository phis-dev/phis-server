import { NextRequest, NextResponse } from "next/server";

import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { unlinkPhiAccountIdentity } from "@/lib/site-auth/identity-unlink";
import { announcePhiIdentityUnlinked, readPhiIdentityId } from "@/lib/site-auth/identity-unlink-notice";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ identityId: string }> };

const NOT_FOUND = () => NextResponse.json({ code: "identity_not_found", error: "Linked sign-in not found." }, { status: 404 });

/**
 * Unlinks a sign-in provider from one's own account (`identityId` as `GET account/security` lists it). `409
 * last_sign_in_method` where a Site the account can sign in to now would be left without a way in: a
 * password set oneself, a passkey or another linked provider the Site offers. The account's other sessions that
 * signed in with that provider end, and the account's primary address is told. Signing in with the
 * provider again can link it again. Answers `{ ok: true }`.
 */
export async function DELETE(request: NextRequest, context: Context) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const identityId = readPhiIdentityId((await context.params).identityId);
  if (identityId === null) return NOT_FOUND();
  const outcome = await unlinkPhiAccountIdentity({ userId: session.userId, identityId, keepSessionId: session.id });
  if (!outcome.ok) {
    return outcome.reason === "identity_not_found"
      ? NOT_FOUND()
      : NextResponse.json({
        code: "last_sign_in_method",
        error: "Without it this account could no longer sign in. Set a password or add a passkey first.",
      }, { status: 409 });
  }
  await announcePhiIdentityUnlinked({
    site,
    userId: session.userId,
    actorUserId: session.userId,
    identityId,
    providerKey: outcome.providerKey,
    revokedSessions: outcome.revokedSessions,
    byAdministrator: false,
    method: request.method,
    path: request.nextUrl.pathname,
  });
  return NextResponse.json({ ok: true });
}
