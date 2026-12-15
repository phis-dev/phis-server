import { NextResponse, type NextRequest } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { isPhiRecord } from "@/lib/helpers/record";
import { normalizePhiEmail } from "@/lib/helpers/normalize";
import { addPhisSiteMember, PhisSiteMemberError } from "@/lib/site-members";
import {
  answerPhisOperatorError,
  PhisOperatorRequestError,
  resolvePhisOperatorSite,
} from "@/lib/site-transfer/operator-route";

export const dynamic = "force-dynamic";

function readOptionalName(body: Record<string, unknown>, key: string) {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new PhisOperatorRequestError(`${key} must be a string.`);
  return value.trim() || null;
}

/**
 * Adds a person to the Site as a plain member, for `phis site member add`. Route class `operator`.
 *
 * Body: `{ email, firstName?, lastName? }`. Answer: `{ userId, email, coreRoleFlags, roleTags,
 * changePassword, linkedExistingAccount, setupMailSent }` -- the Users page's add, with the operator as
 * the one who acts (`addPhisSiteMember`). 409 `account_exists` for a member already. Internal token only.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ siteKey: string }> }) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) {
    return guardError;
  }
  const { siteKey } = await context.params;
  try {
    const body = await request.json().catch(() => null) as unknown;
    if (!isPhiRecord(body) || typeof body.email !== "string") throw new PhisOperatorRequestError("The body must be { email, firstName?, lastName? }.");
    const email = normalizePhiEmail(body.email);
    if (!email || !email.includes("@")) throw new PhisOperatorRequestError("email is not an address.");
    const firstName = readOptionalName(body, "firstName");
    const lastName = readOptionalName(body, "lastName");
    if ((firstName == null) !== (lastName == null)) {
      throw new PhisOperatorRequestError("firstName and lastName come together, or neither.");
    }
    const site = await resolvePhisOperatorSite(siteKey);
    if (!site) {
      return NextResponse.json({ error: `No Site has the key "${siteKey}".` }, { status: 404 });
    }
    try {
      return NextResponse.json(await addPhisSiteMember(site, { email, firstName, lastName, roleFlags: 0 }, { kind: "operator" }));
    } catch (error) {
      if (error instanceof PhisSiteMemberError) {
        return NextResponse.json({ code: error.code, error: error.message }, { status: 409 });
      }
      throw error;
    }
  } catch (error) {
    return answerPhisOperatorError("site.member_add.failed", siteKey, error);
  }
}
