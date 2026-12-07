import { NextRequest, NextResponse } from "next/server";

import { listPhisBillingDocumentsToPrint } from "@/db/billing.mts";
import {
  decodePhisBillingCursor, encodePhisBillingCursor, phisBillingErrorResponse, phisBillingListRows, phisBillingWithRecorderNames, readPhisBillingLimitParam,
} from "@/lib/billing/routes";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/**
 * "To print" in Accounting, Admin and Accountant only: the Site's available invoices, credit notes and
 * reminders delivered on paper that have not gone out yet (`delivery: { channel: "paper", at: null }`),
 * oldest first. Query `cursor`, `limit` (1 to 100, 50). Answers `{ documents, cursor }` as the document list
 * does (list rows without contents, `correctsNumber`, `recordedByName`). Staff open each PDF and mark it sent
 * (`POST .../billing-documents/:id/delivery`).
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const query = request.nextUrl.searchParams;
    const page = await listPhisBillingDocumentsToPrint(getPool(), context.site.id, {
      cursor: decodePhisBillingCursor(query.get("cursor")), limit: readPhisBillingLimitParam(query.get("limit")),
    });
    const rows = await phisBillingListRows(context.site.id, page.documents.map(document => document.record));
    return NextResponse.json({ documents: await phisBillingWithRecorderNames(context.site.id, rows), cursor: encodePhisBillingCursor(page.next) });
  } catch (failure) {
    return phisBillingErrorResponse(failure);
  }
}
