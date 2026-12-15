import { NextRequest, NextResponse } from "next/server";

import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { rejectPhisTaxRateChange } from "@/lib/taxes/rate-table";
import { settlePhisTaxRatesNotice } from "@/lib/taxes/notice";
import { phisTaxActorOf, phisTaxErrorResponse } from "@/lib/taxes/routes";

export const dynamic = "force-dynamic";

/**
 * Rejects a proposed change, recorded as the acting person's (Manager on the accounting ladder, and the Admin): `{ reason }` (1-500
 * characters). Answers `{ change }`; `409` for a change already decided, `404` for none.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const body = await readRequestBody(request);
    const change = await rejectPhisTaxRateChange(getPool(), context.site.id, (await params).id, phisTaxActorOf(context), body.reason as string);
    // The last waiting proposal decided resolves the notice of proposed rates.
    await settlePhisTaxRatesNotice(context.site);
    return NextResponse.json({ change });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
