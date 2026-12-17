import "server-only";

import { listPhisAddonAccessLogGrants } from "@/db/access-log-grants.mts";
import { readPhisAccessSiteState, type PhisAccessLogReaders } from "@/db/access-records";
import { getPool } from "@/lib/db";
import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { describePhisAddonAccessLogAccess, isPhisAccessLogReader, selectPhisAccessLogReaders } from "@/lib/addons/access-log-access";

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

/**
 * The Add-ons whose grants count on the Site: readers that are installed, running there (the capability
 * snapshot's `available`, which is what every other capability asks) and still state `accessLog`. The
 * snapshot is only asked where some installed Add-on is a reader at all, so a Site without any pays nothing.
 */
export async function readPhisAccessLogReaders(siteId: number): Promise<PhisAccessLogReaders> {
  const installed = listInstalledPhisAccessLogReaders().filter((entry) => isPhisAccessLogReader(entry.manifest));
  if (installed.length === 0) return { addonIds: [], asked: [] };
  return selectPhisAccessLogReaders(installed, await readAvailablePhisProviderIds(siteId));
}

/** `readPhisAccessSiteState` with the readers whose grants count, the way every caller but a test asks it. */
export async function loadPhisAccessSiteState(siteId: number) {
  return readPhisAccessSiteState(getPool(), siteId, await readPhisAccessLogReaders(siteId));
}
