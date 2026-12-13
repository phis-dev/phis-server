import "server-only";

import { meetsPhisLevelRequirement, type PhisLevelRequirement } from "@phis/contracts/levels";

import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import type { PhisAddonManifestV1 } from "./contract.ts";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { phisOwnLadderOf, readPhisActingSubject } from "./levels-capability.ts";
import { PHI_CORE_GROUP_PROVIDER_ID } from "@/lib/constants/site-groups";

/**
 * Whether the Site's group administration writes the members of one group, and who besides Maintainer,
 * Admin and the group's Manager may (GROUPS_AND_STORAGE.md, "Who writes an Add-on group's members").
 *
 * A group is *administered here* when it is Core's own; when it is a group an Add-on's manifest declares
 * (`groups`), which is the Site's to fill and always was -- the Add-on's writer refuses it; or when it is one
 * of the groups an Add-on makes at runtime and the manifest hands their members to the Site
 * (`groupWriter.members: "site"`). Both need the Add-on to be available on the Site: a group whose provider
 * is gone grants nothing, so writing into it would only store a promise nobody can read. Everything else --
 * an Add-on's runtime groups it fills itself, a group a Module seeds, a Directory's -- is read here and
 * written at its source, and the routes answer 409 naming that source (owner, 2026-12-13).
 *
 * The opt-in is the manifest because the manifest is covered by a digest the running code cannot rewrite,
 * as `groupWriter` itself is.
 */
export type PhiSiteGroupAdministration = {
  /** Whether Core's administration writes this group's members. */
  administeredHere: boolean;
  /**
   * For an Add-on's group administered here, the requirement that admits somebody besides Maintainer and
   * Admin to its members: the manifest's `groupWriter.requires` (a Shop Manager for the Shop's groups).
   * Null for Core's own groups, for groups not administered here, and where the manifest declares no writer.
   */
  delegatedTo: { requirement: PhisLevelRequirement; manifest: PhisAddonManifestV1 } | null;
  /** Why not, where it is not: said in the 409, so the person reads where the members are written. */
  refusal: string | null;
};

const CORE: PhiSiteGroupAdministration = { administeredHere: true, delegatedTo: null, refusal: null };

/**
 * The administration of one group, from the installed manifest of its provider.
 *
 * `available` is the Site's available providers where the caller already holds them; read otherwise, and
 * only for an Add-on's group -- Core's own need no snapshot.
 */
export async function readPhiSiteGroupAdministration(
  siteId: number,
  group: { providerId: string; key: string },
  available?: ReadonlySet<string>,
): Promise<PhiSiteGroupAdministration> {
  if (group.providerId === PHI_CORE_GROUP_PROVIDER_ID) return CORE;
  const manifest = getPhisAddonInstalledManifest()[group.providerId]?.manifest;
  if (!manifest) {
    return {
      administeredHere: false,
      delegatedTo: null,
      refusal: `This group's members are written by ${group.providerId}, not in the Site's group administration.`,
    };
  }
  if (!(available ?? await readAvailablePhisProviderIds(siteId)).has(group.providerId)) {
    return {
      administeredHere: false,
      delegatedTo: null,
      refusal: `${group.providerId} is not available on this Site, so its groups grant nothing and take no members.`,
    };
  }
  const declared = (manifest.groups ?? []).some((declaration) => declaration.key === group.key);
  if (!declared && manifest.groupWriter?.members !== "site") {
    return {
      administeredHere: false,
      delegatedTo: null,
      refusal: `This group's members are written by ${group.providerId}; its manifest keeps them (groupWriter.members).`,
    };
  }
  return {
    administeredHere: true,
    delegatedTo: manifest.groupWriter ? { requirement: manifest.groupWriter.requires, manifest } : null,
    refusal: null,
  };
}

/**
 * Whether this person meets the requirement an Add-on's group is delegated to, read on the Add-on's own
 * ladder as `groups:v1` reads it for the writer. The Admin always meets it (`meetsPhisLevelRequirement`).
 */
export async function meetsPhiSiteGroupDelegation(
  siteId: number,
  userId: number,
  administration: PhiSiteGroupAdministration,
) {
  const delegated = administration.delegatedTo;
  if (!delegated) return false;
  const subject = await readPhisActingSubject(siteId, userId, phisOwnLadderOf(delegated.manifest));
  return meetsPhisLevelRequirement(subject, delegated.requirement);
}

/**
 * Which of these groups the Site's administration writes the members of, for a list: the Site's available
 * providers are read once, and only where an Add-on's group is among them.
 */
export async function readPhiSiteGroupsAdministeredHere(
  siteId: number,
  groups: readonly { id: number; providerId: string; key: string }[],
): Promise<ReadonlySet<number>> {
  const available = groups.some((group) => group.providerId !== PHI_CORE_GROUP_PROVIDER_ID)
    ? await readAvailablePhisProviderIds(siteId)
    : new Set<string>();
  const administered = new Set<number>();
  for (const group of groups) {
    if ((await readPhiSiteGroupAdministration(siteId, group, available)).administeredHere) administered.add(group.id);
  }
  return administered;
}
