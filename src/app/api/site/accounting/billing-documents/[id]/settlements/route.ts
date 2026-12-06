import { NextRequest, NextResponse } from "next/server";

import { phisBillingErrorResponse } from "@/lib/billing/routes";
import { recordPhisBillingSettlementByStaff } from "@/lib/billing/staff";
import { PhisBillingError } from "@/lib/billing/validation";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/**
 * Records money received for a merchant document by hand (Admin and Accountant): a bank transfer, a QR
 * payment, cash. Body `{ at, amount, method, reference?, idempotencyKey }` -- `at` a day (`YYYY-MM-DD`, its
 * start in the Site's time zone) or an instant, never in the future; `amount` `{ currency, minor }` (what the
 * `money` Form field holds), `minor` a positive whole number of minor units, in the document's currency (any
 * other is refused); `method` `transfer`, `cash`, `offset` or `other` (a settlement by `payment` comes with its
 * payment); `reference` the bank's or payer's, at most 255 characters, `""` or `null` for none. It is
 * `billing:v1` `recordSettlement` with the acting person as `recordedBy`; the same key answers the document as
 * it stands. Where it pays a subscription period's invoice (collection mode `invoice`) the period is settled
 * with it. Answers `{ document, period, periodRefusal }`: the document's settlements and write-off with
 * `recordedByName` (the recording member's display name, else null), `period` the settled period or null,
 * `periodRefusal` `{ code, error }` where settling it was refused (the settlement stands). Refusals
 * `{ error, code }`: `400`, `404`, `409`.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const input = await request.json().catch(() => { throw new PhisBillingError("invalid_input", "The body is a JSON object."); });
    return NextResponse.json(await recordPhisBillingSettlementByStaff({ siteId: context.site.id, siteKey: context.site.key, timeZone: context.site.timeZone,
      actorUserId: context.session.userId }, (await params).id, input));
  } catch (failure) {
    return phisBillingErrorResponse(failure);
  }
}
