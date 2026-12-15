import { NextResponse, type NextRequest } from "next/server";

import { getUserAccountByEmail } from "@/db/user-accounts";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { isPhiRecord } from "@/lib/helpers/record";
import { normalizePhiEmail } from "@/lib/helpers/normalize";
import { PhisSiteMemberError, readPhisRoleFlags, setPhisSiteMemberCoreRoles } from "@/lib/site-members";
import {
  answerPhisOperatorError,
  PhisOperatorRequestError,
  resolvePhisOperatorSite,
} from "@/lib/site-transfer/operator-route";

export const dynamic = "force-dynamic";

/**
 * Sets a member's own Core roles, for `phis site role set`. Route class `operator`.
 *
 * Body: `{ user: "<user id>|<email>", roles: string[] }` -- the roles replace the member's own, `[]`
 * takes them all. Answer: `{ userId, email, coreRoleFlags, roleTags, previousCoreRoleFlags,
 * previousRoleTags }`. 400 `admin_exclusive` for Admin with another role, 404 `not_member`. The rules are
 * the Users page's (`setPhisSiteMemberCoreRoles`). Internal token only.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ siteKey: string }> }) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) {
    return guardError;
  }
  const { siteKey } = await context.params;
  try {
    const body = await request.json().catch(() => null) as unknown;
    if (!isPhiRecord(body) || typeof body.user !== "string" || !Array.isArray(body.roles)
      || body.roles.some((role) => typeof role !== "string")) {
      throw new PhisOperatorRequestError("The body must be { user, roles: [...] }.");
    }
    let roleFlags: number;
    try {
      roleFlags = readPhisRoleFlags(body.roles as string[]);
    } catch (error) {
      throw new PhisOperatorRequestError(error instanceof Error ? error.message : String(error));
    }
    const site = await resolvePhisOperatorSite(siteKey);
    if (!site) {
      return NextResponse.json({ error: `No Site has the key "${siteKey}".` }, { status: 404 });
    }
    const userId = /^[1-9]\d*$/u.test(body.user.trim())
      ? Number(body.user.trim())
      : (await getUserAccountByEmail(normalizePhiEmail(body.user)))?.id ?? null;
    if (userId == null) {
      return NextResponse.json({ code: "not_member", error: `No account has the address ${body.user}.` }, { status: 404 });
    }
    try {
      return NextResponse.json(await setPhisSiteMemberCoreRoles(site, { userId, roleFlags }, { kind: "operator" }));
    } catch (error) {
      if (error instanceof PhisSiteMemberError) {
        return NextResponse.json({ code: error.code, error: error.message }, { status: error.code === "not_member" ? 404 : 400 });
      }
      throw error;
    }
  } catch (error) {
    return answerPhisOperatorError("site.role_set.failed", siteKey, error);
  }
}
