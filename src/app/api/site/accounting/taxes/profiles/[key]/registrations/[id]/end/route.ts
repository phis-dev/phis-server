import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxRegistrations } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { endPhisTaxRegistrationOf } from "@/lib/taxes/rate-table";
import { phisTaxErrorResponse } from "@/lib/taxes/routes";

export const dynamic = "force-dynamic";

/**
 * Ends a registration of a rates profile on a day (Manager on the accounting ladder, and the Admin): `{ expiresAt }`. Answers
 * `{ registrations }`; `409` while a taxable row of its jurisdiction would be left without one (close the row
 * first), `404` for no such registration.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string; id: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const { key, id } = await params;
    const body = await readRequestBody(request);
    await endPhisTaxRegistrationOf(getPool(), context.site.id, key, id, body.expiresAt as string);
    return NextResponse.json({ registrations: await listPhisTaxRegistrations(getPool(), context.site.id, key) });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
