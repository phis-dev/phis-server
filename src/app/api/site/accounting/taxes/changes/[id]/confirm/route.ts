import { NextRequest, NextResponse } from "next/server";

import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { confirmPhisTaxRateChange } from "@/lib/taxes/rate-table";
import { phisTaxActorOf, phisTaxErrorResponse } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * Confirms a proposed change and applies it, recorded as the acting person's (Admin and Accountant; the same
 * person may have proposed it -- owner, 2026-12-06): `{ effectiveOn? }` corrects its date. Answers
 * `{ change, openedRateId, recordedSince }` -- `recordedSince` the sales recorded at the old row since a past
 * date, which correcting is the accountant's decision. `409` for a change already decided or a date the row
 * no longer allows, `404` for none.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const body = await readRequestBody(request);
    if (body.effectiveOn !== undefined && body.effectiveOn !== null && typeof body.effectiveOn !== "string") throw new PhisTaxError("invalid_input", "effectiveOn is a date.");
    return NextResponse.json(await confirmPhisTaxRateChange(getPool(), context.site.id, (await params).id, phisTaxActorOf(context), (body.effectiveOn as string | null | undefined) ?? null));
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
