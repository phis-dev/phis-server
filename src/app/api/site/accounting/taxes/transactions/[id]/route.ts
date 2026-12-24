import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxAnswers, readPhisTaxTransaction } from "@/db/tax-ledger.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { phisTaxErrorResponse } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * One transaction of the ledger (Admin and Accountant): `{ transaction, reversals }` -- oldest first, the
 * reversals of a sale with the reinstatements that took any of them back, or the reinstatement of a
 * reversal; none for a reinstatement. Each names what it answers in `reversesId`. A transaction Core recorded
 * for a payment names it in `payment`. `404` for none.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const stored = await readPhisTaxTransaction(getPool(), context.site.id, (await params).id, null);
    if (!stored) throw new PhisTaxError("not_found", "No such transaction.");
    const reversals = await listPhisTaxAnswers(getPool(), context.site.id, stored.record.id);
    return NextResponse.json({ transaction: stored.record, reversals });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
