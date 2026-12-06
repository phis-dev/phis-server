import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxProfiles } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { phisTaxProfileView } from "@/lib/taxes/routes";

export const dynamic = "force-dynamic";

/**
 * The Site's tax profiles in Accounting > Taxes, read-only (Admin and Accountant): `{ profiles }`, each
 * `{ key, providerKey, providerAddonId, mode, state, homeCountry, probedAt, features }` -- no credentials and
 * no grants. Setting a profile up stays the operator's (`phis tax profile`).
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  return NextResponse.json({ profiles: (await listPhisTaxProfiles(getPool(), context.site.id)).map(phisTaxProfileView) });
}
