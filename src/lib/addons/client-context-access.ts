import type { PhisAddonManifestV1, PhisClientField } from "@phis/contracts/addon";

/** What one active Add-on learns about the client of a request, as the Site's admin sees it. */
export type PhisAddonClientAccessRow = { addonId: string; name: string; fields: PhisClientField[] };

/**
 * The Add-ons that ask for client fields (`requestContext`), with the fields, in Add-on id order. An Add-on
 * that asks for none is not listed: `flags.GlobalPrivacyControl` is all it gets. Pure, so the route and its
 * tests share it.
 */
export function describePhisAddonClientAccess(
  addons: readonly { addonId: string; manifest: Pick<PhisAddonManifestV1, "name" | "requestContext"> }[],
): PhisAddonClientAccessRow[] {
  return addons
    .filter((entry) => (entry.manifest.requestContext?.length ?? 0) > 0)
    .map((entry) => ({ addonId: entry.addonId, name: entry.manifest.name, fields: [...(entry.manifest.requestContext ?? [])] }))
    .sort((left, right) => left.addonId.localeCompare(right.addonId));
}
