import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxTransactionsOf, readPhisTaxTransaction } from "@/db/tax-ledger.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { phisTaxErrorResponse } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * One transaction of the ledger (Admin and Accountant): `{ transaction, reversals }` -- the reversals of a
 * sale oldest first, none for a reversal. A transaction Core recorded for a payment names it in `payment`.
 * `404` for none.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const stored = await readPhisTaxTransaction(getPool(), context.site.id, (await params).id, null);
    if (!stored) throw new PhisTaxError("not_found", "No such transaction.");
    const reversals = stored.record.kind === "sale"
      ? await listPhisTaxTransactionsOf(getPool(), { siteId: context.site.id, consumerAddonId: stored.consumerAddonId }, { reversesId: stored.record.id })
      : [];
    return NextResponse.json({ transaction: stored.record, reversals });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
