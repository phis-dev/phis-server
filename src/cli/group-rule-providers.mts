import { PhisAddonInstallationFlag, type PhisAddonDesiredStateEntry } from "@phis/contracts/addon";

import {
  describePhisInstalledProviders,
  type PhisInstalledProviders,
} from "../db/entitlement-group-rule-sync.mts";
import { findPhisAddonCapabilityClashes } from "../lib/addons/core-capabilities.ts";

/**
 * The installed providers as the server's capability snapshot reads them (`listPhisSnapshotAddonIds`: enabled
 * in the build and no capability clash), from the desired state the command read: what the CLI hands the group
 * rules' sync wherever one of its writes may move what group rules give, so a provider counts as available
 * from the shell exactly where it does in the server.
 */
export function cliInstalledProviders(addons: readonly PhisAddonDesiredStateEntry[]): PhisInstalledProviders {
  return () => {
    const eligible = addons
      .filter((entry) => (entry.flags & PhisAddonInstallationFlag.Enabled) !== 0)
      .filter((entry) => findPhisAddonCapabilityClashes(
        entry.manifest.capabilities,
        addons.filter((other) => other.addonId !== entry.addonId),
      ).length === 0)
      .map((entry) => entry.addonId)
      .sort();
    return describePhisInstalledProviders(Object.fromEntries(addons.map((entry) => [entry.addonId, entry])), eligible);
  };
}
