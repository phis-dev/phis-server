import { NextRequest, NextResponse } from "next/server";

import { listPhisBillingListeners } from "@/lib/billing/capability";
import { getPhisBillingDocumentFor } from "@/lib/billing/documents";
import { phisBillingErrorResponse, phisBillingListRows } from "@/lib/billing/routes";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/**
 * One of the signed-in person's own billing documents, read-only, for the detail of "Invoices and receipts":
 * `{ document }`, the list row (`correctsNumber`, `payPath`, settlements, payment state, `dueAt`) with its
 * structured `content` -- lines, totals and, for a merchant's invoice or reminder, `content.payment` (due date,
 * `iban`/`bic`, `referenceType` and `reference`, `paymentCode` with its scheme and payload); `content` is `null`
 * for a Provider's document. The same rule as the list: only the person's own, never a detached one; `404` for
 * any other.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  try {
    const document = await getPhisBillingDocumentFor({
      siteId: context.site.id, addonId: null, actorUserId: context.session.userId,
      // The person's own only: Admin and Accountant read through the Accounting route.
      billingStaff: async () => false, listeners: listPhisBillingListeners,
    }, (await params).id);
    if (!document) return NextResponse.json({ error: "Document not found." }, { status: 404 });
    const [row] = await phisBillingListRows(context.site.id, [document], { payLinks: true });
    return NextResponse.json({ document: { ...row!, content: document.content } });
  } catch (failure) {
    return phisBillingErrorResponse(failure);
  }
}
