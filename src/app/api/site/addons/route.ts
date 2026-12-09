import { NextRequest, NextResponse } from "next/server";

import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { requireSiteStaffApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/**
 * The Site's installed Add-ons by display name: `{ addons: [{ id, name }] }`, `name` the manifest `name`
 * (required of every manifest). For Staff (any Core role); customers are refused. The UI looks every
 * Add-on id up here instead of each route answering a name.
 */
export async function GET(request: NextRequest) {
  const { error } = await requireSiteStaffApiContext(request);
  if (error) return error;
  const addons = Object.entries(getPhisAddonInstalledManifest())
    .map(([id, entry]) => ({ id, name: entry.manifest.name }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return NextResponse.json({ addons });
}
