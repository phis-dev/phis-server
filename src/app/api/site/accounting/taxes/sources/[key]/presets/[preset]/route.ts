import { NextRequest, NextResponse } from "next/server";

import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { phisTaxErrorResponse } from "@/lib/taxes/routes";
import { readPhisTaxRatePreset } from "@/lib/taxes/runtime";

export const dynamic = "force-dynamic";

/**
 * A preset a rate source offers, asked now and nothing written (Manager on the accounting ladder, and the Admin): `{ preset }`
 * (`PhisTaxRatePreset`), the rows an import would write. `404` for no such source or a preset it does not
 * offer, `503` where the source is not available.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string; preset: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const { key, preset } = await params;
    return NextResponse.json({ preset: (await readPhisTaxRatePreset({ siteId: context.site.id, siteKey: context.site.key }, key, preset)).preset });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
