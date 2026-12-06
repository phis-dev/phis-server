import { NextRequest, NextResponse } from "next/server";

import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { rejectPhisTaxRateChange } from "@/lib/taxes/rate-table";
import { phisTaxActorOf, phisTaxErrorResponse } from "@/lib/taxes/routes";

export const dynamic = "force-dynamic";

/**
 * Rejects a proposed change, recorded as the acting person's (Admin and Accountant): `{ reason }` (1-500
 * characters). Answers `{ change }`; `409` for a change already decided, `404` for none.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const body = await readRequestBody(request);
    return NextResponse.json({ change: await rejectPhisTaxRateChange(getPool(), context.site.id, (await params).id, phisTaxActorOf(context), body.reason as string) });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
