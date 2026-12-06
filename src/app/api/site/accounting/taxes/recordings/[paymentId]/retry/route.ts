import { NextRequest, NextResponse } from "next/server";

import { retryPhisPaymentRecordTasks } from "@/db/payment-records.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { phisTaxErrorResponse } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Retry of a failed tax recording (Admin and Accountant): starts the payment's given-up `tax` record task
 * again from its first attempt; `payments.records.collect` records it at its next run, posted when the fact
 * happened. Body `{ refundId? }`: absent, every failed one of the payment; `null`, the capture's; an id, that
 * refund's. Answers `{ retried }`; `404` where nothing of it had failed.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ paymentId: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const { paymentId } = await params;
    const body = await readRequestBody(request);
    if (!UUID.test(paymentId)) throw new PhisTaxError("not_found", "No failed tax recording of this payment.");
    if (body.refundId !== undefined && body.refundId !== null && (typeof body.refundId !== "string" || !UUID.test(body.refundId))) {
      throw new PhisTaxError("invalid_input", "refundId is a refund's id or null for the capture.");
    }
    const retried = await retryPhisPaymentRecordTasks(getPool(), context.site.id, paymentId, "tax", body.refundId as string | null | undefined);
    if (retried === 0) throw new PhisTaxError("not_found", "No failed tax recording of this payment.");
    return NextResponse.json({ retried });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
