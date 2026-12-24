import "server-only";

import { NextResponse, type NextRequest } from "next/server";
import { PhiMemberTokenScope, type PhiMemberTokenAccountErrorCode } from "@phis/contracts/member-token";

import {
  canPhiViewerAccess,
  PHI_ACCESS_CONTENT_EDITING,
  PHI_ACCESS_PUBLISHING,
  PHI_ACCESS_SITE_ADMIN,
  PHI_ACCESS_SITE_MAINTENANCE,
  PHI_ACCESS_SITE_MEDIA,
  PHI_ACCESS_STAFF,
  PHI_ACCESS_STRUCTURE_AUTHORING,
  type PhiViewerAccessPolicy,
} from "@/lib/authorization";
import { getEffectiveUserSiteAuthorization } from "@/db/user-site-memberships";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";

export function phiMemberTokenAccountRefusal(
  code: PhiMemberTokenAccountErrorCode,
  status: number,
  error: string,
) {
  return NextResponse.json({ error, code }, { status });
}

export const PHI_FACTOR_TOO_NEW_MESSAGE = "This factor was set up during this session. Sign in again with it first.";

/** What each scope bit needs of a person before it can do anything. */
const SCOPE_POLICIES: readonly (readonly [number, PhiViewerAccessPolicy])[] = [
  [PhiMemberTokenScope.Read, PHI_ACCESS_STAFF],
  [PhiMemberTokenScope.Content, PHI_ACCESS_CONTENT_EDITING],
  [PhiMemberTokenScope.Structure, PHI_ACCESS_STRUCTURE_AUTHORING],
  [PhiMemberTokenScope.Publish, PHI_ACCESS_PUBLISHING],
  [PhiMemberTokenScope.Members, PHI_ACCESS_SITE_MAINTENANCE],
  [PhiMemberTokenScope.Settings, PHI_ACCESS_SITE_ADMIN],
  [PhiMemberTokenScope.Commands, PHI_ACCESS_STAFF],
  [PhiMemberTokenScope.Media, PHI_ACCESS_SITE_MEDIA],
];

/**
 * How every `auth/account/tokens` route starts: the session (cookie and CSRF, never a token -- the guard
 * refuses one here) of a person who holds a Core role on the Site. `allowedScopeFlags` is what those roles
 * give today; a wider scope is accepted and does nothing, since every request is judged by the person's own
 * rights again.
 */
export async function requirePhiMemberTokenAccount(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return { site: null, session: null, allowedScopeFlags: 0, error };
  const authorization = await getEffectiveUserSiteAuthorization(session.userId, site.id);
  const viewer = {
    authenticated: true,
    roleClaims: authorization.roleClaims,
    groupClaims: authorization.groupClaims,
    levelClaims: authorization.levelClaims,
  };
  if (!authorization.enabled || !canPhiViewerAccess(viewer, PHI_ACCESS_STAFF)) {
    return {
      site: null,
      session: null,
      allowedScopeFlags: 0,
      error: phiMemberTokenAccountRefusal("staff_only", 403, "Member tokens are for staff of this Site."),
    };
  }
  const allowedScopeFlags = SCOPE_POLICIES.reduce(
    (flags, [bit, policy]) => (canPhiViewerAccess(viewer, policy) ? flags | bit : flags),
    0,
  );
  return { site, session, allowedScopeFlags, error: null };
}
