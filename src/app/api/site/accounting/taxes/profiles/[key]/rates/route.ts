import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxRates, readPhisTaxProfile } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { phisTaxErrorResponse, phisTaxRateView, readPhisTaxDateParam } from "@/lib/taxes/routes";
import { PhisTaxError, phisTaxDateIn } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * A profile's rate table (Accounting > Settings: Manager on `@phis/server/core:accounting` who works in Accounting, and the Admin): `?on=YYYY-MM-DD` the rows that apply that day (default
 * today in the Site's time zone), `?all=1` every row. Answers `{ on, rows }` (`on` `null` for all), each row
 * a `PhisTaxRate` with `silentSince`, the day its sources stopped answering for it. `404` for no such profile.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const { key } = await params;
    const query = request.nextUrl.searchParams;
    if (query.get("all") !== null && query.get("all") !== "1") throw new PhisTaxError("invalid_input", "all is 1.");
    if (query.get("all") === "1" && query.get("on")) throw new PhisTaxError("invalid_input", "Name on or all, not both.");
    if (!await readPhisTaxProfile(getPool(), context.site.id, key)) throw new PhisTaxError("not_found", "No such tax profile.");
    const on = query.get("all") === "1" ? null : readPhisTaxDateParam(query.get("on"), "on") ?? phisTaxDateIn(new Date(), context.site.timeZone);
    return NextResponse.json({ on, rows: (await listPhisTaxRates(getPool(), context.site.id, key, on)).map(phisTaxRateView) });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
