import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxJournal } from "@/db/tax-ledger.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { decodePhisTaxCursor, phisTaxErrorResponse, phisTaxPage, readPhisTaxDateParam, readPhisTaxLimitParam } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * The Site's tax ledger (Admin and Accountant), newest first: `from` and `to` (posted, `YYYY-MM-DD` in the
 * Site's time zone), `profile`, `addon` (the consumer), `mode` (`live`, the default, or `test`), `limit`
 * (1-100, default 50), `cursor`. Answers `{ transactions, cursor }` (`PhisTaxTransaction`).
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const query = request.nextUrl.searchParams;
    const mode = query.get("mode") || "live";
    if (mode !== "live" && mode !== "test") throw new PhisTaxError("invalid_input", "mode is live or test.");
    const from = readPhisTaxDateParam(query.get("from"), "from");
    const to = readPhisTaxDateParam(query.get("to"), "to");
    if (from !== null && to !== null && to < from) throw new PhisTaxError("invalid_input", "to is on or after from.");
    const limit = readPhisTaxLimitParam(query.get("limit"));
    const after = decodePhisTaxCursor(query.get("cursor"), 1)?.[0] ?? null;
    const page = phisTaxPage(await listPhisTaxJournal(getPool(), context.site.id, context.site.timeZone, {
      profileKey: query.get("profile") || null, consumerAddonId: query.get("addon") || null, from, to, mode, limit: limit + 1, after,
    }), limit, transaction => [transaction.id]);
    return NextResponse.json({ transactions: page.rows, cursor: page.cursor });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
