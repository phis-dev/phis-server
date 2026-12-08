import "server-only";

import { PhisAddonInstallationFlag } from "@phis/contracts/addon";
import {
  PHI_CORE_ROLE_PROVIDER_ID,
  PHI_LADDER_DUTY_MASK,
  PHI_TEAM_GRANTABLE_ROLE_MASK,
  PhiBaseRole,
  getPhiViewerLevel,
  getPhiViewerRoleFlags,
  type PhiAccessSubject,
  type PhiLadderKey,
  type PhiViewerLevelClaim,
} from "@phis/contracts/access";
import {
  PHI_LADDER_GRANTABLE_LEVEL_MAX,
  combinePhiLadderStandings,
  type PhiGrantOrigin,
  type PhiLadderGrant,
  type PhiLadderStanding,
  type PhiTeamGrants,
  type PhiUserStanding,
  type PhisAddonDutyDescriptor,
  type PhisKnownLadders,
} from "@phis/contracts/levels";
import { PhiGroupMembershipFlags, readPhiGroupMembershipLevel, type PhiGroupMembershipFlagValue } from "@phis/contracts/site-groups";

import type { PhiLadderStandingRow, PhiTeamCoreRoleRow } from "@/db/ladder-grants.mts";
import { getPhisAddonInstalledManifest } from "./installed.ts";

/**
 * The ladders of a Site and how a person stands on them (AUTHORIZATION.md, "Levels and duties").
 *
 * A ladder counts on a Site while its Add-on is enabled in the installed state and available on the Site --
 * the set dispatch, jobs and events already treat as "this Add-on is here". A grant on any other ladder is
 * kept and counts for nothing; it starts to count again the day the Add-on is back. Core keeps no ladder of
 * its own in this release (`@phis/server/core:*` is reserved for one).
 */

export type PhiCountingLadder = {
  ladder: PhiLadderKey;
  /** The duties the current manifest declares, in its source language. */
  duties: readonly PhisAddonDutyDescriptor[];
  /** Their bits as a mask: a stored duty bit outside it counts for nothing. */
  dutyMask: number;
  sourceLocale: string | null;
};

/** The ladders that count on a Site, in the order the installed state lists the Add-ons. */
export function listPhiCountingLadders(availableProviderIds: ReadonlySet<string>): Map<string, PhiCountingLadder> {
  const ladders = new Map<string, PhiCountingLadder>();
  for (const [addonId, entry] of Object.entries(getPhisAddonInstalledManifest())) {
    if ((entry.flags & PhisAddonInstallationFlag.Enabled) === 0 || !availableProviderIds.has(addonId)) continue;
    const duties = entry.manifest.duties ?? [];
    ladders.set(addonId, {
      ladder: addonId as PhiLadderKey,
      duties,
      dutyMask: duties.reduce((mask, duty) => mask | (1 << duty.bit), 0),
      sourceLocale: entry.manifest.sourceLocale ?? null,
    });
  }
  return ladders;
}

/** The counting ladders as the contract's readers take them (`readPhiLadderGrant`, `readPhiTeamGrants`). */
export function phiKnownLadders(ladders: ReadonlyMap<string, PhiCountingLadder>): PhisKnownLadders {
  return new Map([...ladders].map(([key, ladder]) => [key, new Set(ladder.duties.map((duty) => duty.bit))]));
}

/**
 * The viewer's `levelClaims`: per counting ladder the maximum level and the union of duties over every origin
 * (`combinePhiLadderStandings`), duties narrowed to the bits the manifest declares. The Admin and Manager
 * rules are not folded in; the evaluators in `@phis/contracts/access` apply them.
 */
export function projectPhiViewerLevelClaims(
  rows: readonly Pick<PhiLadderStandingRow, "ladder_key" | "level" | "duties">[],
  ladders: ReadonlyMap<string, PhiCountingLadder>,
): PhiViewerLevelClaim[] {
  const byLadder = new Map<string, { level: number; duties: number }[]>();
  for (const row of rows) {
    if (!ladders.has(row.ladder_key)) continue;
    byLadder.set(row.ladder_key, [...(byLadder.get(row.ladder_key) ?? []), { level: row.level, duties: row.duties }]);
  }
  const claims: PhiViewerLevelClaim[] = [];
  for (const [key, ladder] of ladders) {
    const standings = byLadder.get(key);
    if (!standings) continue;
    const combined = combinePhiLadderStandings(standings);
    if (combined.level === 0) continue;
    claims.push({ ladder: ladder.ladder, level: combined.level, duties: combined.duties & ladder.dutyMask });
  }
  return claims;
}

function teamOrigin(row: { group_id: number; group_name: string; team_level: number }): PhiGrantOrigin {
  return {
    kind: "team",
    groupId: row.group_id,
    groupName: row.group_name,
    teamLevel: (readPhiGroupMembershipLevel(row.team_level) ?? PhiGroupMembershipFlags.Member) as PhiGroupMembershipFlagValue,
  };
}

/**
 * Everything one person holds on a Site with its origins (`PhiUserStanding`): what user administration and a
 * ladder's grant page show ("Accountant through Team Accounting"). Only counting ladders; the Admin's
 * standing on every ladder is read from `coreRoles.flags`, not listed.
 */
export function projectPhiUserStanding(input: {
  userId: number;
  personalCoreRoleFlags: number;
  teamCoreRoleRows: readonly PhiTeamCoreRoleRow[];
  ladderRows: readonly PhiLadderStandingRow[];
  ladders: ReadonlyMap<string, PhiCountingLadder>;
}): PhiUserStanding {
  const roleOrigins: { origin: PhiGrantOrigin; flags: number }[] = [];
  if (input.personalCoreRoleFlags > 0) roleOrigins.push({ origin: { kind: "personal" }, flags: input.personalCoreRoleFlags });
  for (const row of input.teamCoreRoleRows) {
    const flags = row.role_flags & PHI_TEAM_GRANTABLE_ROLE_MASK;
    if (flags > 0) roleOrigins.push({ origin: teamOrigin(row), flags });
  }
  const ladders: PhiLadderStanding[] = [];
  for (const [key, ladder] of input.ladders) {
    const rows = input.ladderRows.filter((row) => row.ladder_key === key);
    if (rows.length === 0) continue;
    const origins = rows.map((row) => ({
      origin: row.group_id === null
        ? { kind: "personal" as const }
        : teamOrigin({ group_id: row.group_id, group_name: row.group_name ?? "", team_level: row.team_level ?? 0 }),
      level: row.level,
      duties: row.duties & ladder.dutyMask,
    }));
    const combined = combinePhiLadderStandings(origins);
    ladders.push({ ladder: ladder.ladder, level: combined.level, duties: combined.duties & ladder.dutyMask, origins });
  }
  return {
    userId: input.userId,
    coreRoles: { flags: roleOrigins.reduce((flags, entry) => flags | entry.flags, 0), origins: roleOrigins },
    ladders,
  };
}

/* ------------------------------------------------------------------------------------------------ */
/* Who may grant what                                                                                */
/* ------------------------------------------------------------------------------------------------ */

export type PhiGrantRefusal =
  | "ladder_unknown"
  | "not_permitted"
  | "self"
  | "level_too_high"
  | "manager_is_admins";

/** Whether the actor is the Site's Admin (effective Core roles; a Team never carries Admin). */
export function isPhiSiteAdmin(subject: Pick<PhiAccessSubject, "roleClaims">) {
  return (getPhiViewerRoleFlags(subject, PHI_CORE_ROLE_PROVIDER_ID) & PhiBaseRole.Admin) !== 0;
}

/** Whether the actor manages a ladder: Manager on it (the Admin is Manager on every ladder). */
export function isPhiLadderManager(subject: Pick<PhiAccessSubject, "roleClaims" | "levelClaims">, ladder: PhiLadderKey) {
  return getPhiViewerLevel(subject, ladder) >= PhiGroupMembershipFlags.Manager;
}

/**
 * Whether the actor may set one person's own grant on one ladder from `before` to `after` (null: none).
 *
 * The Admin grants anything to anybody but themselves (they hold everything anyway). The ladder's Manager
 * grants levels up to Editor and every duty, never Manager, and never touches a grant that stands at Manager
 * -- a Manager is made and unmade by the Admin. Nobody grants anything to themselves, and nobody takes their
 * own grant back through this either: leaving a ladder is the Admin's to record.
 */
export function decidePhiLadderGrant(input: {
  actor: Pick<PhiAccessSubject, "roleClaims" | "levelClaims">;
  actorUserId: number | null;
  targetUserId: number;
  ladders: ReadonlyMap<string, PhiCountingLadder>;
  ladder: PhiLadderKey;
  before: Pick<PhiLadderGrant, "level" | "duties"> | null;
  after: Pick<PhiLadderGrant, "level" | "duties"> | null;
}): { allowed: true } | { allowed: false; reason: PhiGrantRefusal } {
  const ladder = input.ladders.get(input.ladder);
  if (!ladder) return { allowed: false, reason: "ladder_unknown" };
  if (input.after && (input.after.duties & ~ladder.dutyMask & PHI_LADDER_DUTY_MASK) !== 0) {
    return { allowed: false, reason: "ladder_unknown" };
  }
  // The operator on the command line has no account here and stands above the Admin.
  if (input.actorUserId === null) return { allowed: true };
  if (input.actorUserId === input.targetUserId) return { allowed: false, reason: "self" };
  if (isPhiSiteAdmin(input.actor)) return { allowed: true };
  if (!isPhiLadderManager(input.actor, input.ladder)) return { allowed: false, reason: "not_permitted" };
  if ((input.before?.level ?? 0) > PHI_LADDER_GRANTABLE_LEVEL_MAX) return { allowed: false, reason: "manager_is_admins" };
  if ((input.after?.level ?? 0) > PHI_LADDER_GRANTABLE_LEVEL_MAX) return { allowed: false, reason: "level_too_high" };
  return { allowed: true };
}

/**
 * Whether the actor may change what one Team carries from `before` to `after`.
 *
 * Core roles are the Admin's alone. A ladder's entry is the Admin's or that ladder's Manager's, and a Manager
 * changes no other ladder's entry. The contract reader (`readPhiTeamGrants`) has already refused Admin and
 * Maintainer bits and a level above Editor. Nobody changes a Team they stand in: that would be granting
 * themselves (the Admin holds everything already and is let through).
 */
export function decidePhiTeamGrants(input: {
  actor: Pick<PhiAccessSubject, "roleClaims" | "levelClaims">;
  actorUserId: number | null;
  actorIsMember: boolean;
  ladders: ReadonlyMap<string, PhiCountingLadder>;
  before: PhiTeamGrants;
  after: PhiTeamGrants;
}): { allowed: true } | { allowed: false; reason: PhiGrantRefusal; ladder?: string } {
  for (const grant of input.after.ladders) {
    if (!input.ladders.has(grant.ladder)) {
      const unchanged = input.before.ladders.some((entry) => JSON.stringify(entry) === JSON.stringify(grant));
      if (!unchanged) return { allowed: false, reason: "ladder_unknown", ladder: grant.ladder };
    }
  }
  if (input.actorUserId === null) return { allowed: true };
  if (isPhiSiteAdmin(input.actor)) return { allowed: true };
  if (input.actorIsMember) return { allowed: false, reason: "self" };
  if (input.before.coreRoleFlags !== input.after.coreRoleFlags) return { allowed: false, reason: "not_permitted" };
  const key = (grant: PhiTeamGrants["ladders"][number]) => JSON.stringify({
    ladder: grant.ladder,
    maxLevel: grant.maxLevel,
    duties: [...grant.duties].sort((a, b) => a.duty - b.duty),
  });
  const touched = new Set<string>();
  for (const grant of input.before.ladders) {
    const now = input.after.ladders.find((entry) => entry.ladder === grant.ladder);
    if (!now || key(now) !== key(grant)) touched.add(grant.ladder);
  }
  for (const grant of input.after.ladders) {
    if (!input.before.ladders.some((entry) => entry.ladder === grant.ladder)) touched.add(grant.ladder);
  }
  for (const ladder of touched) {
    if (!isPhiLadderManager(input.actor, ladder as PhiLadderKey)) return { allowed: false, reason: "not_permitted", ladder };
  }
  return { allowed: true };
}
