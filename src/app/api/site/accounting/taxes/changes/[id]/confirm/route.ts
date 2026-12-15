import { NextRequest, NextResponse } from "next/server";

import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { confirmPhisTaxRateChange } from "@/lib/taxes/rate-table";
import { settlePhisTaxRatesNotice } from "@/lib/taxes/notice";
import { phisTaxActorOf, phisTaxErrorResponse, phisTaxOptionalText } from "@/lib/taxes/routes";

export const dynamic = "force-dynamic";

/**
 * Confirms a proposed change and applies it, recorded as the acting person's (Manager on the accounting ladder, and the Admin; the same
 * person may have proposed it -- owner, 2026-12-06): `{ effectiveOn? }` (`""` is none) corrects its date. Answers
 * `{ change, openedRateId, recordedSince }` -- `recordedSince` the sales recorded at the old row since a past
 * date, which correcting is the accountant's decision. `409` for a change already decided or a date the row
 * no longer allows, `404` for none.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const body = await readRequestBody(request);
    const effectiveOn = phisTaxOptionalText(body.effectiveOn, "effectiveOn");
    const confirmed = await confirmPhisTaxRateChange(getPool(), context.site.id, (await params).id, phisTaxActorOf(context), effectiveOn);
    // The last waiting proposal decided resolves the notice of proposed rates.
    await settlePhisTaxRatesNotice(context.site);
    return NextResponse.json(confirmed);
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
