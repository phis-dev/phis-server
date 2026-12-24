import { NextRequest, NextResponse } from "next/server";

import { listUserAuthIdentities } from "@/db/site-auth";
import { getUserAccountById } from "@/db/user-accounts";
import { getUserSiteMembership } from "@/db/user-site-memberships";
import { requireSiteMaintainerApiContext } from "@/lib/guards/site-admin-api";
import { parseStrictPositiveInt } from "@/lib/helpers/request";
import { isPhiAccountOwnedBySite } from "@/lib/site-account-ownership";
import { unlinkPhiAccountIdentity } from "@/lib/site-auth/identity-unlink";
import { announcePhiIdentityUnlinked, readPhiIdentityId } from "@/lib/site-auth/identity-unlink-notice";

export const dynamic = "force-dynamic";

const NOT_FOUND = () => NextResponse.json({ code: "identity_not_found", error: "Linked sign-in not found." }, { status: 404 });

/** The Site's Admin or Maintainer, about another person who is a member of this Site and of no other. */
async function requireMember(request: NextRequest) {
  const { context, error } = await requireSiteMaintainerApiContext(request);
  const refuse = (response: NextResponse) => ({ context: null, userId: 0, error: response });
  if (error) return refuse(error);
  const userId = parseStrictPositiveInt(new URL(request.url).searchParams.get("userId"));
  if (!userId) return refuse(NextResponse.json({ error: "Missing userId." }, { status: 400 }));
  if (userId === context.session.userId) {
    return refuse(NextResponse.json({ error: "Your own sign-in providers are unlinked in your account." }, { status: 403 }));
  }
  if (!(await getUserSiteMembership(userId, context.site.id))) {
    return refuse(NextResponse.json({ error: "User not found." }, { status: 404 }));
  }
  // The providers are the account's: seeing or unlinking one reaches every Site it belongs to.
  const account = await getUserAccountById(userId);
  if (!account || !isPhiAccountOwnedBySite(account, context.site.id)) {
    return refuse(NextResponse.json({
      code: "account_shared",
      error: "This account also belongs to other sites; only the person can see and unlink its sign-in providers.",
    }, { status: 409 }));
  }
  return { context, userId, error: null };
}

/**
 * The linked sign-in providers of one of the Site's members (`?userId=`), for the Site Admin and the Site
 * Maintainer: `{ identities: [{ id, providerKey, createdAt, lastUsedAt }] }`. They are the account's, so
 * an account that belongs to another Site too is `409 account_shared`.
 */
export async function GET(request: NextRequest) {
  const { userId, error } = await requireMember(request);
  if (error) return error;
  const identities = await listUserAuthIdentities(userId);
  return NextResponse.json({
    identities: identities.map(({ id, providerKey, createdAt, lastUsedAt }) => ({ id, providerKey, createdAt, lastUsedAt })),
  });
}

/**
 * Unlinks a sign-in provider from a member's account (`?userId=&identityId=`), for the Site Admin and the
 * Site Maintainer, on an account of this Site alone (`409 account_shared` otherwise). The Site keeps its
 * way in, or `409 last_sign_in_method`. Its sessions that signed in with that provider end, and the member is told that an
 * administrator of this Site did it. Never one's own account. Answers `{ ok: true }`.
 */
export async function DELETE(request: NextRequest) {
  const { context, userId, error } = await requireMember(request);
  if (error) return error;
  const identityId = readPhiIdentityId(new URL(request.url).searchParams.get("identityId"));
  if (identityId === null) return NOT_FOUND();
  const outcome = await unlinkPhiAccountIdentity({ userId, identityId, keepSessionId: null });
  if (!outcome.ok) {
    return outcome.reason === "identity_not_found"
      ? NOT_FOUND()
      : NextResponse.json({
        code: "last_sign_in_method",
        error: "Without it the member could no longer sign in. They need a password or a passkey first.",
      }, { status: 409 });
  }
  await announcePhiIdentityUnlinked({
    site: context.site,
    userId,
    actorUserId: context.session.userId,
    identityId,
    providerKey: outcome.providerKey,
    revokedSessions: outcome.revokedSessions,
    byAdministrator: true,
    method: request.method,
    path: request.nextUrl.pathname,
  });
  return NextResponse.json({ ok: true });
}
