import { NextRequest, NextResponse } from "next/server";

import { orderPhisTaxRateSources } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { phisTaxErrorResponse, phisTaxSourceView } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * The order the Site's rate sources are asked in, a Core setting of Accounting > Settings > Taxes (a Manager on
 * `@phis/server/core:accounting` who works in Accounting, and the Admin; owner, 2026-12-09): `{ keys }`, every source once, first
 * first. Answers `{ sources }`; `400` where a source is missing, named twice or unknown.
 */
export async function PUT(request: NextRequest) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const body = await readRequestBody(request);
    if (!Array.isArray(body.keys) || body.keys.some(key => typeof key !== "string")) throw new PhisTaxError("invalid_input", "keys is the list of source keys.");
    return NextResponse.json({ sources: (await orderPhisTaxRateSources(getPool(), context.site.id, body.keys as string[])).map(phisTaxSourceView) });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
