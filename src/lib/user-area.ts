import "server-only";

import { resolvePhiCmsHomeAreaKey } from "@phis/contracts/cms";

import { PHI_CORE_ROLE_PROVIDER_ID, getPhiViewerRoleFlags } from "@/lib/authorization";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import type { PhiResolvedUserArea } from "@/lib/constants/cms-areas";
import { hasPhiFlag } from "@/lib/helpers/flags";

/**
 * The Area a person lands in after signing in.
 *
 * The rule is the registry's (`resolvePhiCmsHomeAreaKey` over `PHI_CMS_AREAS`): the first staff Area whose
 * `home` meets the person's effective Core roles -- their own and their Teams' -- and the App for a
 * customer. Two cases stay the server's: nobody signed in lands in Public, and an outstanding password
 * change is made in the App, which carries the Form, whatever the roles say.
 */
export function resolvePhiUserArea(input: {
  authenticated: boolean;
  /** The effective role claims (`composeEffectiveUserSiteAuthorization`), Team roles included. */
  roleClaims?: readonly import("@/lib/authorization").PhiViewerRoleClaim[];
  /** The account's flags, for the one of them that decides the Area over the roles. */
  accountFlags?: number;
}): PhiResolvedUserArea {
  if (!input.authenticated) {
    return "public";
  }
  if (hasPhiFlag(input.accountFlags ?? 0, PhiUserAccountFlag.MustChangePassword)) {
    return "app";
  }
  return resolvePhiCmsHomeAreaKey(getPhiViewerRoleFlags({ roleClaims: input.roleClaims }, PHI_CORE_ROLE_PROVIDER_ID));
}
