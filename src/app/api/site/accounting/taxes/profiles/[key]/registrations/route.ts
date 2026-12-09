import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxRegistrations, readPhisTaxProfile } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { addPhisTaxRegistrations } from "@/lib/taxes/rate-table";
import { phisTaxErrorResponse, phisTaxOptionalText } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/** A profile's registrations (Accounting > Settings: Manager on the accounting ladder, and the Admin): `{ registrations }`, each `{ id, jurisdiction, kind, taxId, activeFrom, expiresAt }`. `404` for no such profile. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const { key } = await params;
    if (!await readPhisTaxProfile(getPool(), context.site.id, key)) throw new PhisTaxError("not_found", "No such tax profile.");
    return NextResponse.json({ registrations: await listPhisTaxRegistrations(getPool(), context.site.id, key) });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}

/**
 * Adds registrations to a rates profile (Manager on the accounting ladder, and the Admin), one per jurisdiction named:
 * `{ jurisdictions (1-60), kind, taxId: string | null, activeFrom, expiresAt: string | null }` (`""` is null). Answers `201`
 * with `{ ids, registrations }`; `400` with the rule a field breaks, `409` for a tax service's or a retired profile.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const { key } = await params;
    const body = await readRequestBody(request);
    if (!Array.isArray(body.jurisdictions) || typeof body.kind !== "string" || typeof body.activeFrom !== "string") {
      throw new PhisTaxError("invalid_input", "Send { jurisdictions, kind, taxId, activeFrom, expiresAt }; taxId and expiresAt may be null.");
    }
    const taxId = phisTaxOptionalText(body.taxId, "taxId");
    const expiresAt = phisTaxOptionalText(body.expiresAt, "expiresAt");
    const ids = await addPhisTaxRegistrations(getPool(), context.site.id, key, {
      jurisdictions: body.jurisdictions as string[], kind: body.kind, taxId, activeFrom: body.activeFrom, expiresAt,
    });
    return NextResponse.json({ ids, registrations: await listPhisTaxRegistrations(getPool(), context.site.id, key) }, { status: 201 });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
