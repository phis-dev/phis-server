import { NextResponse, type NextRequest } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { isPhiRecord } from "@/lib/helpers/record";
import { selectPhisSiteTheme } from "@/lib/site-transfer/area";
import {
  answerPhisOperatorError,
  PhisOperatorRequestError,
  resolvePhisOperatorSite,
} from "@/lib/site-transfer/operator-route";

export const dynamic = "force-dynamic";

/**
 * Makes one of the Site's stored Themes its live Theme, for `phis theme use`. Route class `operator`.
 *
 * Body: `{ key }`. Answer: `{ site, key, revisionId }`; 409 while the Theme has an open Working Draft.
 * Internal token only; the Site is the one in the address.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ siteKey: string }> }) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) {
    return guardError;
  }
  const { siteKey } = await context.params;
  try {
    const body = await request.json().catch(() => null) as unknown;
    if (!isPhiRecord(body) || typeof body.key !== "string" || !body.key.trim()) {
      throw new PhisOperatorRequestError("The body must be { key }.");
    }
    const site = await resolvePhisOperatorSite(siteKey);
    if (!site) {
      return NextResponse.json({ error: `No Site has the key "${siteKey}".` }, { status: 404 });
    }
    return NextResponse.json(await selectPhisSiteTheme(site, body.key.trim().toLowerCase(), { kind: "operator" }));
  } catch (error) {
    return answerPhisOperatorError("site.theme_use.failed", siteKey, error);
  }
}
