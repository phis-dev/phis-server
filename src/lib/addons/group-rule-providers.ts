import "server-only";

import {
  describePhisInstalledProviders,
  type PhisInstalledProvider,
} from "@/db/entitlement-group-rule-sync.mts";
import { listPhisSnapshotAddonIds } from "@/lib/addons/capability-snapshot";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";

/**
 * The installed providers as this server's capability snapshot reads them (`listPhisSnapshotAddonIds`: in the
 * installed manifest, enabled in the build, no clash), for the group rules' sync to judge availability with
 * the snapshot's own database half (`entitlement-group-rule-sync.mts`). Passed as it is wherever a write may
 * move what group rules give: the sync calls it only on a Site that has rules.
 */
export function readPhisInstalledProviders(): readonly PhisInstalledProvider[] {
  const manifest = getPhisAddonInstalledManifest();
  return describePhisInstalledProviders(manifest, listPhisSnapshotAddonIds(manifest));
}
