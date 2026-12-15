import { NextResponse, type NextRequest } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { isPhiRecord } from "@/lib/helpers/record";
import { revertPhisSiteArea } from "@/lib/site-transfer/area";
import {
  answerPhisOperatorError,
  PhisOperatorRequestError,
  readPhisBooleanBody,
  resolvePhisOperatorSite,
} from "@/lib/site-transfer/operator-route";

export const dynamic = "force-dynamic";

/**
 * Takes an Area back to an earlier revision, for `phis area revert`. Route class `operator`.
 *
 * Body: `{ revisionId, publish }`. Answer: `{ site, area, part, restoredFromRevisionId, revisionId,
 * published }`. Internal token only; the Site and Area are the ones in the address.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ siteKey: string; area: string }> }) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) {
    return guardError;
  }
  const { siteKey, area } = await context.params;
  try {
    const body = await request.json().catch(() => null) as unknown;
    if (!isPhiRecord(body) || !Number.isSafeInteger(body.revisionId) || (body.revisionId as number) <= 0) {
      throw new PhisOperatorRequestError("The body must be { revisionId, publish }.");
    }
    const publish = readPhisBooleanBody(body, "publish");
    const site = await resolvePhisOperatorSite(siteKey);
    if (!site) {
      return NextResponse.json({ error: `No Site has the key "${siteKey}".` }, { status: 404 });
    }
    return NextResponse.json(await revertPhisSiteArea(site, area, body.revisionId as number, publish, { kind: "operator" }));
  } catch (error) {
    return answerPhisOperatorError("site.area_revert.failed", siteKey, error);
  }
}
