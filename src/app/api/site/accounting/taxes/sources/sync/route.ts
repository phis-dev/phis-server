import { NextRequest, NextResponse } from "next/server";

import { claimPhisTaxRateSyncCheck } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { PHIS_TAX_RATES_CHECK_NOW_SECONDS } from "@/lib/constants/taxes";
import { phisTaxErrorResponse } from "@/lib/taxes/routes";
import { runPhisTaxRateSync } from "@/lib/taxes/runtime";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * "Check now" (Manager on the accounting ladder, and the Admin): asks the Site's rate sources at once, as the job `taxes.rates.sync`
 * does, and writes what they report differently as proposals; where it proposed changes, the Site's Admins
 * and Accountants are notified. Answers `{ result }` (`PhisTaxRateSyncResult`); `429` while the sources were
 * asked -- by the job or a person -- within the last 10 minutes.
 */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    if (!await claimPhisTaxRateSyncCheck(getPool(), context.site.id, PHIS_TAX_RATES_CHECK_NOW_SECONDS)) {
      throw new PhisTaxError("rate_limited", "The rate sources were asked less than 10 minutes ago.");
    }
    const result = await runPhisTaxRateSync({ siteId: context.site.id, siteKey: context.site.key, timeZone: context.site.timeZone }, AbortSignal.timeout(10 * 60_000));
    return NextResponse.json({ result });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
