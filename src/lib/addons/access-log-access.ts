import { PHIS_CORE_CAPABILITIES, type PhisAddonManifestV1 } from "@phis/contracts/addon";
import type { PhisAccessField } from "@phis/contracts/access-log";

import type { PhisAddonAccessLogGrant } from "../../db/access-log-grants.mts";
import { isPhisAccessField, phisAccessFieldBitsOf, phisAccessFieldsOf } from "../constants/access-log.ts";

/**
 * What a Site has granted the Add-ons that read access records (`access-log:v1`), one row per Add-on requiring
 * the capability: the optional fields its manifest asks for, what is granted, what of that counts -- the
 * intersection with what the manifest still asks -- and what awaits a grant. Pure, and free of `server-only`:
 * `phis addon access-log` and `GET /api/site/admin/access-log-grants` answer from it.
 */
export type PhisAddonAccessLogAccessRow = {
  addonId: string;
  /** What the manifest asks for beyond the classes. */
  fields: PhisAccessField[];
  /** Whether the Add-on holds a grant at all (the classes only, with `granted` empty). */
  holdsGrant: boolean;
  granted: PhisAccessField[];
  effective: PhisAccessField[];
  awaiting: PhisAccessField[];
  grantedAt: string | null;
  grantedByUserId: number | null;
};

export function isPhisAccessLogReader(manifest: Pick<PhisAddonManifestV1, "requiredCoreCapabilities">) {
  return manifest.requiredCoreCapabilities.includes(PHIS_CORE_CAPABILITIES.accessLog);
}

/** The optional fields a manifest asks for. */
export function readPhisAccessLogAsked(manifest: Pick<PhisAddonManifestV1, "accessLog">): PhisAccessField[] {
  return (manifest.accessLog?.fields ?? []).filter(isPhisAccessField);
}

export function describePhisAddonAccessLogAccess(
  addons: readonly { addonId: string; manifest: Pick<PhisAddonManifestV1, "requiredCoreCapabilities" | "accessLog"> }[],
  grants: readonly PhisAddonAccessLogGrant[],
): PhisAddonAccessLogAccessRow[] {
  const byAddon = new Map(grants.map((grant) => [grant.addonId, grant]));
  return addons
    .filter((entry) => isPhisAccessLogReader(entry.manifest))
    .map((entry) => {
      const asked = readPhisAccessLogAsked(entry.manifest);
      const held = byAddon.get(entry.addonId);
      const grantedBits = held?.fields ?? 0;
      return {
        addonId: entry.addonId,
        fields: asked,
        holdsGrant: held !== undefined,
        granted: phisAccessFieldsOf(grantedBits),
        effective: phisAccessFieldsOf(grantedBits & phisAccessFieldBitsOf(asked)),
        awaiting: asked.filter((field) => (grantedBits & phisAccessFieldBitsOf([field])) === 0),
        grantedAt: held?.grantedAt ?? null,
        grantedByUserId: held?.grantedByUserId ?? null,
      };
    });
}

/**
 * The fields a grant may name for an Add-on: a part of what its manifest asks for (possibly none: the classes
 * only), without duplicates. Answers the fields, or the reason they cannot be granted.
 */
export function readPhisAccessLogGrantFields(
  asked: readonly PhisAccessField[],
  named: unknown,
): { fields: PhisAccessField[] } | { error: string } {
  if (
    !Array.isArray(named) || new Set(named).size !== named.length
    || named.some((field) => !isPhisAccessField(field) || !asked.includes(field))
  ) {
    return { error: `fields is a list, without duplicates, of what the Add-on asks for: ${asked.join(", ") || "nothing beyond the classes"}.` };
  }
  return { fields: named as PhisAccessField[] };
}

/**
 * The Add-ons whose grants count for recording on a Site: they require `access-log:v1`, still state `accessLog`
 * in their manifest and are among `available` (installed and running on the Site). One entry per Add-on, in
 * the order given, with the optional fields its manifest asks for as bits. A grant of an Add-on that is gone,
 * disabled, or no longer a reader stays in the table and counts for nothing.
 */
export function selectPhisAccessLogReaders(
  installed: readonly { addonId: string; manifest: Pick<PhisAddonManifestV1, "requiredCoreCapabilities" | "accessLog"> }[],
  available: ReadonlySet<string>,
): { addonIds: string[]; asked: number[] } {
  const readers = installed.filter(
    (entry) => isPhisAccessLogReader(entry.manifest) && entry.manifest.accessLog !== undefined && available.has(entry.addonId),
  );
  return {
    addonIds: readers.map((entry) => entry.addonId),
    asked: readers.map((entry) => phisAccessFieldBitsOf(readPhisAccessLogAsked(entry.manifest))),
  };
}
