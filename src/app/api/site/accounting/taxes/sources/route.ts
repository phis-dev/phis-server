import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxRateSources, readPhisTaxRateSync } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { phisTaxSourceView } from "@/lib/taxes/routes";

export const dynamic = "force-dynamic";

/**
 * The Site's rate sources in their order and the schedule they are asked on (Admin and Accountant; the
 * order and the schedule are changed under Settings, Admin only): `{ sources, schedule }`, each source
 * `{ key, providerKey, providerAddonId, position, probe, probedAt }` without credentials, the schedule
 * `{ everyDays, lastRunAt, lastResult }`. Adding and removing a source stays the operator's (`phis tax sources`).
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  return NextResponse.json({
    sources: (await listPhisTaxRateSources(getPool(), context.site.id)).map(phisTaxSourceView),
    schedule: await readPhisTaxRateSync(getPool(), context.site.id),
  });
}
