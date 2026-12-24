import { PhiBaseRole } from "@phis/contracts/access";
import type { PhiMemberTokenRefusal } from "@phis/contracts/member-token";

/*
 * Admins and Maintainers may not be changed through a member token, and no token makes anybody one (owner,
 * 2026-12-24). Pure, so every route that acts on a member asks the same question. A token's owner acting on
 * their own record is held to the routes' own-account rules instead.
 */

/** Whether any of these Core role flags, held or about to be held, puts the member out of a token's reach. */
export function phiRolesReservedFromMemberTokens(...coreRoleFlags: readonly number[]) {
  return coreRoleFlags.some((flags) => (flags & (PhiBaseRole.Admin | PhiBaseRole.Maintainer)) !== 0);
}

/** The 403 such a request is answered with. */
export const PHI_MEMBER_TOKEN_ROLE_RESERVED = {
  code: "member_token_role_reserved",
  error: "A member token cannot change an Admin or Maintainer, or make anybody one. A signed-in Admin must do this in the browser.",
} as const satisfies PhiMemberTokenRefusal;
