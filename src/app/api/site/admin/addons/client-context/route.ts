import { NextRequest, NextResponse } from "next/server";

import { readPhisAddonCapabilityStates } from "@/db/server-addons";
import { describePhisAddonClientAccess } from "@/lib/addons/client-context-access";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/**
 * What the active Add-ons of this Site learn about the client of a request (manifest `requestContext`):
 * `{ addons: [{ addonId, name, fields }] }`, one row per Add-on that is enabled for the Site and asks for
 * at least one of `ip`, `userAgent`, `platform`, `languages`. Core stores none of it; the list is what the
 * Site's privacy notice names. Site Admin only.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const installed = Object.entries(getPhisAddonInstalledManifest()).map(([addonId, entry]) => ({ addonId, manifest: entry.manifest }));
  const states = await readPhisAddonCapabilityStates(installed.map((entry) => entry.addonId), context.site.id);
  const active = installed.filter((entry) => {
    const state = states.get(entry.addonId);
    return Boolean(
      state?.registry.globallyEnabled
      && state.siteState?.requestedEnabled
      && state.siteState.configurationStatus === "ready",
    );
  });
  return NextResponse.json({ addons: describePhisAddonClientAccess(active) });
}
