import "server-only";

import { listPhisAddonAccessLogGrants } from "@/db/access-log-grants.mts";
import { getPool } from "@/lib/db";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { describePhisAddonAccessLogAccess } from "@/lib/addons/access-log-access";

/**
 * The Site Admin's view of `access-log:v1` grants (`/api/site/admin/access-log-grants`): every installed Add-on
 * requiring the capability, enabled or not -- a grant may be given before it runs -- with the Site's grant
 * beside what its manifest asks.
 */
export function listInstalledPhisAccessLogReaders() {
  return Object.entries(getPhisAddonInstalledManifest())
    .map(([addonId, entry]) => ({ addonId, manifest: entry.manifest }))
    .sort((left, right) => left.addonId.localeCompare(right.addonId));
}

export async function readSitePhisAccessLogAccess(siteId: number, addonId?: string) {
  const readers = listInstalledPhisAccessLogReaders().filter((entry) => addonId === undefined || entry.addonId === addonId);
  return describePhisAddonAccessLogAccess(readers, await listPhisAddonAccessLogGrants(getPool(), siteId));
}
