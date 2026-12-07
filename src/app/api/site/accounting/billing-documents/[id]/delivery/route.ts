import { NextRequest, NextResponse } from "next/server";

import { changePhisBillingDeliveryByStaff } from "@/lib/billing/delivery";
import { phisBillingErrorResponse } from "@/lib/billing/routes";
import { PhisBillingError } from "@/lib/billing/validation";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/**
 * A merchant document's delivery, by Admin or Accountant. Body `{ action }`: `sent` -- it went out now
 * (printed and posted, or packed with the goods) and leaves "to print"; a repeat answers it as it stands;
 * `email` -- one still to go out is sent by Core by e-mail instead (only a person's, not detached); `paper` --
 * one still to go out by e-mail goes to "to print" instead. Answers `{ document }` with `recordedByName` as the
 * detail does; refusals `{ error, code }`: `400`, `404`, `409` for a document Core does not deliver, one
 * withdrawn, without a file yet (`sent`), or gone out already (`email`, `paper`). `sent` owes
 * `billing-document.changed`.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const input = await request.json().catch(() => { throw new PhisBillingError("invalid_input", "The body is a JSON object."); });
    return NextResponse.json(await changePhisBillingDeliveryByStaff({ siteId: context.site.id }, (await params).id, input));
  } catch (failure) {
    return phisBillingErrorResponse(failure);
  }
}
