import { NextRequest, NextResponse } from "next/server";

import { phisBillingErrorResponse } from "@/lib/billing/routes";
import { writeOffPhisBillingDocumentByStaff } from "@/lib/billing/staff";
import { PhisBillingError } from "@/lib/billing/validation";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/**
 * Writes off what is still open of a merchant document (Admin and Accountant). Body `{ reason, idempotencyKey }`,
 * `reason` 1 to 500 characters; written off now, by the acting person. It is `billing:v1` `writeOff`: Core
 * reverses no tax -- the issuer, told by `billing-document.changed`, reverses it where its settings reduce the
 * tax for a bad debt. The same key answers the document as it stands. Answers `{ document }`, its settlements
 * and write-off with `recordedByName` (the recording member's display name, else null); refusals
 * `{ error, code }`: `400`, `404`, `409` for a document that is paid, written off under another key, or has no
 * payment state.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const input = await request.json().catch(() => { throw new PhisBillingError("invalid_input", "The body is a JSON object."); });
    return NextResponse.json(await writeOffPhisBillingDocumentByStaff({ siteId: context.site.id, siteKey: context.site.key, timeZone: context.site.timeZone,
      actorUserId: context.session.userId }, (await params).id, input));
  } catch (failure) {
    return phisBillingErrorResponse(failure);
  }
}
