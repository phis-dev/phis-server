import { NextRequest, NextResponse } from "next/server";

import { listPhisPaymentRecordTasks } from "@/db/payment-records.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { decodePhisTaxCursor, phisTaxErrorResponse, phisTaxPage, readPhisTaxLimitParam } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * "Failed recordings" (Admin and Accountant, design/TAXES.md section 14): the tax Core records for payments
 * under `stated`, newest fact first, `state` `failed` (the default), `pending` or `done`, `limit` (1-100,
 * default 50), `cursor`. Answers `{ recordings, cursor }`, each `{ paymentId, refundId, consumerAddonId,
 * reference, state, attempts, lastError, factAt, createdAt, nextAttemptAt }` (`refundId` `null`: the capture).
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const query = request.nextUrl.searchParams;
    const state = query.get("state") || "failed";
    if (state !== "failed" && state !== "pending" && state !== "done") throw new PhisTaxError("invalid_input", "state is failed, pending or done.");
    const limit = readPhisTaxLimitParam(query.get("limit"));
    const cursor = decodePhisTaxCursor(query.get("cursor"), 2);
    const page = phisTaxPage(await listPhisPaymentRecordTasks(getPool(), context.site.id, "tax", state, limit + 1,
      cursor ? { paymentId: cursor[0]!, refundId: cursor[1] ?? null } : null), limit, task => [task.paymentId, task.refundId]);
    return NextResponse.json({ recordings: page.rows, cursor: page.cursor });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
