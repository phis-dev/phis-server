import { createHash } from "node:crypto";

/**
 * The digest an instance reports for the Add-on set it serves (`server_instances.addon_manifest_digest`):
 * one hash over every installed Add-on's id, installation flags, manifest digest and package version,
 * sorted by id. The serving process computes it from the desired state it reads, and `phis addon
 * enable|upgrade` from the state it just wrote, to wait until every instance serves it -- one function,
 * so the two cannot drift apart. Free of `server-only` for that reason.
 */
export function computePhisAddonBuildDigest(
  entries: ReadonlyArray<{ addonId: string; flags: number; manifestDigest: string; packageVersion: string }>,
) {
  const buildState = [...entries]
    .sort((left, right) => left.addonId.localeCompare(right.addonId))
    .map((entry) => ({
      addonId: entry.addonId,
      flags: entry.flags,
      manifestDigest: entry.manifestDigest,
      packageVersion: entry.packageVersion,
    }));
  return createHash("sha256").update(JSON.stringify(buildState)).digest("hex");
}
