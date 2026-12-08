/*
 * The flags themselves live in `@phis/contracts/access`: the site UI checks a viewer against the same
 * bits, and two hand-kept copies of a bitmask is a way to give somebody the wrong role silently. The keys
 * admin payloads use come from the same place (`PHI_BASE_ROLE_OPTIONS`), Staff included.
 */
export { PhiBaseRole } from "@phis/contracts/access";

import { PHI_BASE_ROLE_OPTIONS, type PhiBaseRoleKey } from "@phis/contracts/access";

/** Stable role keys as accepted by admin section payloads; the bitmask derivation is server-authoritative. */
export const PHI_BASE_ROLE_FLAGS_BY_KEY: Readonly<Record<PhiBaseRoleKey, number>> = Object.fromEntries(
  PHI_BASE_ROLE_OPTIONS.map((option) => [option.value, option.flag]),
) as Record<PhiBaseRoleKey, number>;

export function buildPhiBaseRoleFlags(roleKeys: readonly string[]): number | null {
  let flags = 0;
  for (const roleKey of roleKeys) {
    const flag = (PHI_BASE_ROLE_FLAGS_BY_KEY as Readonly<Record<string, number>>)[roleKey];
    if (flag === undefined) {
      return null;
    }
    flags |= flag;
  }
  return flags;
}

export function readPhiBaseRoleKeys(flags: number): string[] {
  return Object.entries(PHI_BASE_ROLE_FLAGS_BY_KEY)
    .filter(([, flag]) => (flags & flag) !== 0)
    .map(([roleKey]) => roleKey);
}
