import { NextRequest, NextResponse } from "next/server";

import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";
import { readSitePhisAccessLogAccess } from "@/lib/site-access-log";

export const dynamic = "force-dynamic";

/**
 * What this Site lets Add-ons read of its access records (`access-log:v1`): `{ addons: [{ addonId, fields,
 * holdsGrant, granted, effective, awaiting, grantedAt, grantedByUserId }] }`, one row per installed Add-on
 * requiring `access-log:v1`. `fields` is what the manifest asks beyond the classes (`ipPrefix`, `visitorKey`,
 * `userAgent`), `holdsGrant` whether the Add-on reads records at all, `granted` the Site's grant, `effective`
 * what of it counts (granted and still asked), `awaiting` what is asked and not granted. Site Admin only.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  return NextResponse.json({ addons: await readSitePhisAccessLogAccess(context.site.id) });
}
