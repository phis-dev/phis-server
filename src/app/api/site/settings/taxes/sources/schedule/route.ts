import { NextRequest, NextResponse } from "next/server";

import { readPhisTaxRateSync, setPhisTaxRateSyncEvery } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { phisTaxErrorResponse } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * How many days apart the job `taxes.rates.sync` asks the Site's rate sources (Accounting > Settings > Taxes: a
 * Manager on `@phis/server/core:accounting` who works in Accounting, and the Admin; 30 unless set):
 * `{ everyDays }` (1-366). Answers `{ schedule }` (`{ everyDays, lastRunAt, lastResult }`).
 */
export async function PUT(request: NextRequest) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const body = await readRequestBody(request);
    const days = body.everyDays;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 366) throw new PhisTaxError("invalid_input", "everyDays is 1 to 366.");
    await setPhisTaxRateSyncEvery(getPool(), context.site.id, days);
    return NextResponse.json({ schedule: await readPhisTaxRateSync(getPool(), context.site.id) });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
