import "server-only";

import type {
  PhisAddonGroupDescriptor,
  PhisAddonGroupWriterDescriptor,
  PhisGroupEdgeLevel,
  PhisGroupsCapabilityV1,
  PhisUserProjection,
} from "./contract.ts";
import { PHIS_GROUP_EDGE_LEVELS } from "@phis/contracts/addon";
import {
  listPhiGroupEdges,
  PhiGroupNestingError,
  readPhiGroupEdgeFlags,
  removePhiGroupEdge,
  writePhiGroupEdge,
} from "@/db/site-group-nesting.mts";
import {
  findFirstSharedSiteGroupMember,
  listDirectSiteGroupIdsForUser,
  listSiteGroupMembers,
  listSiteGroupsForUser,
  getSiteGroupById,
  projectSiteGroupMemberForMember,
  readEffectiveGroupMembershipFlags,
  removeLocalSiteGroupMembership,
  setLocalSiteGroupMembership,
} from "@/db/site-groups";
import {
  PhiGroupMembershipFlags,
  phiGroupLevelFlags,
  phiGroupLevelOf,
} from "@/lib/constants/site-groups";
import {
  createPhisAddonSiteGroup,
  readPhisAddonSiteGroupKey,
  readPhisAddonSiteGroups,
  retirePhisAddonSiteGroup,
} from "@/db/server-addon-groups.mts";
import { isPhiSiteMember } from "@/db/server-addon-owner.mts";
import type { PhisLevelRequirement } from "@phis/contracts/levels";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";
import { getPool } from "@/lib/db";
import { schedulePhisGroupRuleAnnouncement } from "./event-trigger.ts";
import { readPhisInstalledProviders } from "./group-rule-providers.ts";

export class PhisAddonGroupWriteError extends Error {}

const isManager = (flags: number) =>
  (flags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager;

/**
 * Group facts, bounded by the acting user.
 *
 * Every answer here is one the acting user could already have obtained through the Site's own group
 * routes, projected exactly as those project it. That is the rule in one sentence: **an Add-on sees
 * what its actor sees.** It fixes the disclosure question without a second policy to keep in step, and
 * it means no question here can turn a Site's user table into a directory an Add-on can walk.
 *
 * `projectSiteGroupMemberForMember` is what does the projecting, which is why an address never appears:
 * it sets `email` to null and discloses a company only where the group's own flag says to. That
 * decision belongs to the group's Manager, and an Add-on inherits it rather than being asked.
 */

function project(
  member: Awaited<ReturnType<typeof listSiteGroupMembers>>[number],
  groupFlags: number,
): PhisUserProjection {
  const projected = projectSiteGroupMemberForMember(member, groupFlags);
  return {
    userId: projected.userId,
    displayName: projected.displayName,
    companyName: projected.companyName,
  };
}

export function buildPhisAddonGroupsCapability(input: {
  addonId: string;
  siteId: number;
  actorUserId: number | null;
  /** Absent where the manifest declares no writer, and then every write below is refused. */
  groupWriter?: PhisAddonGroupWriterDescriptor | null;
  /**
   * The groups the manifest declares, which the writer leaves alone -- except that one stating `nest` takes
   * the Add-on's own groups as members, up to its `maxLevel`.
   */
  declaredGroups?: readonly Pick<PhisAddonGroupDescriptor, "key" | "nest">[];
  /** Whether the actor meets a requirement on the Add-on's ladder (`groupWriter.requires` asks it). */
  meets: (requirement: PhisLevelRequirement) => Promise<boolean>;
}): PhisGroupsCapabilityV1 {
  const { addonId, siteId, actorUserId } = input;
  const declaredKeys = new Set((input.declaredGroups ?? []).map((group) => group.key));
  const declaredNest = new Map((input.declaredGroups ?? []).flatMap((group) =>
    group.nest ? [[group.key, group.nest.maxLevel] as const] : []));
  // Whether the manifest hands its groups' members to the Site (`groupWriter.members: "site"`).
  const membersBySite = input.groupWriter?.members === "site";

  /**
   * Whether this caller may write groups at all.
   *
   * Two conditions and both are the manifest's: that it asked for a writer, and that the acting user
   * meets the policy it stated. Refused loudly, unlike the reads above -- there is nothing to withhold
   * here, and a swallowed write would look to an Add-on exactly like one that happened.
   */
  async function requireWriter() {
    const policy = input.groupWriter?.requires;
    if (!policy) {
      throw new PhisAddonGroupWriteError(
        `${addonId} declares no groupWriter, so it cannot make or administer groups.`,
      );
    }
    if (actorUserId == null) {
      throw new PhisAddonGroupWriteError("A group is made for somebody, and nobody is acting here.");
    }
    if (!await input.meets(policy)) {
      throw new PhisAddonGroupWriteError(
        "This caller does not meet the policy the manifest states for making a group.",
      );
    }
  }

  /** The group has to be this Add-on's, checked before every write and never inferred from the id. */
  async function requireOwnGroup(groupId: number) {
    const key = await readPhisAddonSiteGroupKey(getPool(), { addonId, siteId, groupId });
    if (key == null) {
      throw new PhisAddonGroupWriteError(`Group ${groupId} is not ${addonId}'s to administer.`);
    }
    if (declaredKeys.has(key)) {
      /*
       * A group the manifest declares is one the Site always has, filled by its administrators. The
       * writer's policy may be far below theirs, so filling such a group at runtime would be a way past
       * whoever the Site trusted with it.
       */
      throw new PhisAddonGroupWriteError(
        `Group "${key}" is declared in the manifest, so it is the Site's to fill, not the writer's.`,
      );
    }
  }

  /** The groups the actor is in, which is the boundary every answer below is drawn against. */
  async function actorGroups() {
    return actorUserId == null ? [] : listSiteGroupsForUser(siteId, actorUserId);
  }

  /**
   * The groups the actor is in directly, for the answers about other people. An edge grants reach, never
   * acquaintance: somebody who is in `customers` through their firm's group is nobody's colleague there, so
   * `members` and `user` never walk it (owner, 2026-12-13). `myGroups` keeps every claim, as reach.
   */
  async function actorDirectGroups() {
    if (actorUserId == null) return [];
    const [groups, direct] = await Promise.all([actorGroups(), listDirectSiteGroupIdsForUser(siteId, actorUserId)]);
    return groups.filter((group) => direct.has(group.id));
  }

  async function memberOf(groupId: number) {
    return (await actorDirectGroups()).some(
      (group) =>
        group.id === groupId &&
        (group.membershipFlags & PhiGroupMembershipFlags.Member) === PhiGroupMembershipFlags.Member,
    );
  }

  /**
   * Whether the actor may administer the members of this group without the writer's policy: the Manager of
   * the Add-on's own Company group (a vendor's contact naming colleagues). Never the Manager level, never a
   * Manager's row and never their own -- that stays with the writer, as a group Manager's authority stops
   * below their own level everywhere else.
   */
  async function companyManagerMayWrite(groupId: number, input: { userId: number; nextFlags?: number }) {
    if (actorUserId == null || input.userId === actorUserId) return false;
    const group = (await actorGroups()).find((candidate) => candidate.id === groupId);
    if (!group || group.kind !== PhiSiteGroupKind.Company || !isManager(group.membershipFlags)) return false;
    if (isManager(input.nextFlags ?? 0)) return false;
    const current = await readEffectiveGroupMembershipFlags(siteId, groupId, input.userId);
    return !isManager(current);
  }

  /** The writer's policy, or failing it the Company Manager's narrower authority over their own group. */
  async function requireMemberWriter(groupId: number, input: { userId: number; nextFlags?: number }) {
    if (membersBySite) {
      /*
       * The manifest handed these members to the Site's group administration: one membership, one writer.
       * The Add-on keeps making and retiring its groups; who is in them is written where the Site writes
       * its own (`PUT /api/site/groups`), by Maintainer and Admin, the group's Manager, and whoever meets
       * `groupWriter.requires` (owner, 2026-12-13).
       */
      throw new PhisAddonGroupWriteError(
        `${addonId} states groupWriter.members "site": its groups' members are written in the Site's group administration.`,
      );
    }
    try {
      await requireWriter();
    } catch (refusal) {
      if (!(refusal instanceof PhisAddonGroupWriteError) || !await companyManagerMayWrite(groupId, input)) throw refusal;
    }
  }

  return Object.freeze({
    async declared() {
      // Read by provider id, so an Add-on gets its own and nobody else's -- including no Core group,
      // whose ids are not this Add-on's business.
      return readPhisAddonSiteGroups(getPool(), { addonId, siteId });
    },

    async myGroups() {
      return (await actorGroups()).flatMap((group) => {
        const level = phiGroupLevelOf(group.membershipFlags);
        // A membership whose bits amount to no level is one this build does not understand, and
        // reporting it without one would invite a caller to treat it as the lowest.
        return level ? [{ id: group.id, key: group.key, name: group.name, level }] : [];
      });
    },

    async members(groupId) {
      if (!await memberOf(groupId)) {
        // Empty rather than an error: "not a group you are in" and "a group with nobody in it" are the
        // same answer to someone who may not know which of the two it is.
        return [];
      }
      const group = await getSiteGroupById(siteId, groupId);
      if (!group) {
        return [];
      }
      const members = await listSiteGroupMembers(siteId, groupId, { direct: true });
      return members.map((member) => project(member, group.flags));
    },

    async user(userId) {
      if (actorUserId == null) {
        return null;
      }
      /*
       * The first group the two share settles the disclosure. Trying every group and taking the most
       * generous would let a person's company leak out of the one group that discloses it -- so the
       * groups go to the database in the actor's order, and the first that holds the person answers.
       */
      const groups = await actorDirectGroups();
      const shared = await findFirstSharedSiteGroupMember(siteId, groups.map((group) => group.id), userId);
      if (!shared) {
        return null;
      }
      const group = groups.find((candidate) => candidate.id === shared.groupId);
      return group ? project(shared.member, group.flags) : null;
    },

    async create({ key, name, kind }) {
      await requireWriter();
      // An Add-on makes Companies and Projects; a Team is staff structure, made by the Admin or a Maintainer.
      if (kind !== PhiSiteGroupKind.Company && kind !== PhiSiteGroupKind.Project) {
        throw new PhisAddonGroupWriteError("An Add-on creates groups of kind Company or Project only.");
      }
      if (declaredKeys.has(key)) {
        // The upsert would rename it and bring it back from retirement, and the writes after would fill it.
        throw new PhisAddonGroupWriteError(
          `"${key}" is a group the manifest declares; the writer makes groups of its own.`,
        );
      }
      const action = await createPhisAddonSiteGroup(getPool(), { addonId, siteId, key, name, kind, providers: readPhisInstalledProviders });
      // A group asked for again comes back from retirement, and with it what its rules give its members.
      if (action.action === "restored") schedulePhisGroupRuleAnnouncement(siteId);
      if (action.action === "kind_differs") {
        throw new PhisAddonGroupWriteError(`"${key}" exists as a group of another kind; a group's kind never changes.`);
      }
      return { id: action.groupId, key: action.key, name };
    },

    async addMember({ groupId, userId, level }) {
      const membershipFlags = phiGroupLevelFlags(level);
      if (membershipFlags === null) {
        throw new PhisAddonGroupWriteError(`"${String(level)}" is not a membership level.`);
      }
      await requireMemberWriter(groupId, { userId, nextFlags: membershipFlags });
      await requireOwnGroup(groupId);
      if (!await isPhiSiteMember(getPool(), siteId, userId)) {
        // Refused rather than written: a membership for somebody who cannot sign in to this Site grants
        // nothing and would sit there looking like standing.
        throw new PhisAddonGroupWriteError(`User ${userId} is not an active member of this Site.`);
      }
      await setLocalSiteGroupMembership({
        siteId, groupId, userId, membershipFlags, providerId: addonId,
      });
      return true;
    },

    async removeMember({ groupId, userId }) {
      await requireMemberWriter(groupId, { userId });
      await requireOwnGroup(groupId);
      await removeLocalSiteGroupMembership({ siteId, groupId, userId, providerId: addonId });
      return true;
    },

    async retire({ groupId }) {
      await requireWriter();
      await requireOwnGroup(groupId);
      const retired = await retirePhisAddonSiteGroup(getPool(), { addonId, siteId, groupId, providers: readPhisInstalledProviders });
      if (retired) schedulePhisGroupRuleAnnouncement(siteId);
      return retired;
    },

    async nest({ groupId, memberGroupId, level }) {
      const flags = (PHIS_GROUP_EDGE_LEVELS as readonly unknown[]).includes(level)
        ? readPhiGroupEdgeFlags(phiGroupLevelFlags(level))
        : null;
      if (flags === null) {
        throw new PhisAddonGroupWriteError(`"${String(level)}" is no edge level; an edge carries member, author or editor.`);
      }
      await requireWriter();
      // Both groups this Add-on's and in service; ownership bounds every Add-on write, an edge's too.
      const key = await readPhisAddonSiteGroupKey(getPool(), { addonId, siteId, groupId });
      const memberKey = await readPhisAddonSiteGroupKey(getPool(), { addonId, siteId, groupId: memberGroupId });
      if (key == null || memberKey == null) {
        throw new PhisAddonGroupWriteError(`Both groups have to be ${addonId}'s own and in service.`);
      }
      if (declaredKeys.has(key)) {
        /*
         * A declared group is the Site's to fill, and nesting is a way of filling one: only where the
         * manifest says this group takes member groups, and no higher than it says.
         */
        const maxLevel = declaredNest.get(key);
        if (!maxLevel) {
          throw new PhisAddonGroupWriteError(`Group "${key}" is declared without nest, so it takes no member groups.`);
        }
        if (PHIS_GROUP_EDGE_LEVELS.indexOf(level) > PHIS_GROUP_EDGE_LEVELS.indexOf(maxLevel)) {
          throw new PhisAddonGroupWriteError(`Group "${key}" takes member groups at most at ${maxLevel}.`);
        }
      }
      try {
        await writePhiGroupEdge(getPool(), {
          siteId, groupId, memberGroupId, membershipFlags: flags, providerId: addonId, createdByUserId: actorUserId,
          providers: readPhisInstalledProviders,
        });
        schedulePhisGroupRuleAnnouncement(siteId);
      } catch (error) {
        if (error instanceof PhiGroupNestingError) throw new PhisAddonGroupWriteError(`${error.code}: ${error.message}`);
        throw error;
      }
      return true;
    },

    async unnest({ groupId, memberGroupId }) {
      await requireWriter();
      // Only an edge this Add-on wrote, which links only its own groups.
      const removed = await removePhiGroupEdge(getPool(), {
        siteId, groupId, memberGroupId, providerId: addonId, providers: readPhisInstalledProviders,
      });
      if (removed) schedulePhisGroupRuleAnnouncement(siteId);
      return removed;
    },

    async nesting() {
      return (await listPhiGroupEdges(getPool(), siteId, { providerId: addonId })).flatMap((edge) => {
        const level = phiGroupLevelOf(edge.membershipFlags);
        return level && level !== "manager"
          ? [{ groupId: edge.groupId, memberGroupId: edge.memberGroupId, level: level as PhisGroupEdgeLevel }]
          : [];
      });
    },
  } satisfies PhisGroupsCapabilityV1);
}
