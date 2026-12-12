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
  isPhisLadderLevelOffered,
  phisEffectiveLadderLevel,
  readPhisAddonLevels,
  type PhiGrantOrigin,
  type PhiLadderInactiveReason,
  type PhiLadderGrant,
  type PhiLadderStanding,
  type PhiTeamGrants,
  type PhiUserStanding,
  type PhisAddonDutyDescriptor,
  type PhisAddonLevelDescriptions,
  type PhisKnownLadders,
} from "@phis/contracts/levels";
import { PhiGroupMembershipFlags, readPhiGroupMembershipLevel, type PhiGroupMembershipFlagValue } from "@phis/contracts/site-groups";

import type { PhiLadderStandingRow, PhiTeamCoreRoleRow } from "@/db/ladder-grants.mts";
import { PHI_CORE_LADDER_LABELS, PHI_CORE_LADDER_LEVEL_DESCRIPTIONS, PHI_CORE_LADDER_LEVELS, PHI_CORE_LADDERS, holdsPhiLadderRequiredRole } from "@/lib/authorization";
import { getPhisAddonInstalledManifest } from "./installed.ts";

/**
 * The ladders of a Site and how a person stands on them (AUTHORIZATION.md, "Levels and duties").
 *
 * An Add-on's ladder counts on a Site while the Add-on declares the levels it offers (manifest `levels`) and is
 * enabled in the installed state and available on the Site -- the set dispatch, jobs and events already treat as
 * "this Add-on is here". An Add-on without `levels` has no ladder. A grant on any other ladder is kept and counts
 * for nothing; it starts to count again the day the ladder is back. Core's own ladders (`PHI_CORE_LADDERS`,
 * `@phis/server/core:<qualifier>`) count on every Site, as Core's provider is always effective, with the levels
 * `PHI_CORE_LADDER_LEVELS` declares for each; they declare no duties.
 *
 * A grant of a level the ladder does not offer (any more) counts as the highest offered level not above it
 * (`phisEffectiveLadderLevel`), and nothing counts for somebody who is not Staff: a person without any Core role,
 * their own or a Team's, holds no level (customers hold no level).
 */

export type PhiCountingLadder = {
  ladder: PhiLadderKey;
  /**
   * What a grant surface calls it: for Core's ladders their English label (`PHI_CORE_LADDER_LABELS`), for an
   * Add-on's the package name its manifest states -- the manifest carries no other name.
   */
  label: string;
  /** The duties the current manifest declares, in its source language. */
  duties: readonly PhisAddonDutyDescriptor[];
  /** Their bits as a mask: a stored duty bit outside it counts for nothing. */
  dutyMask: number;
  /** The levels it offers, `PhisLadderLevels` flags with Member among them: a grant counts as the highest of them not above it. */
  levels: number;
  /** What each offered level lets a person do, in `sourceLocale` (English for Core's ladders). */
  levelDescriptions: PhisAddonLevelDescriptions;
  sourceLocale: string | null;
};

/** The ladders that count on a Site: Core's first, then the Add-ons' in the order the installed state lists them. */
export function listPhiCountingLadders(availableProviderIds: ReadonlySet<string>): Map<string, PhiCountingLadder> {
  const ladders = new Map<string, PhiCountingLadder>();
  for (const ladder of PHI_CORE_LADDERS) {
    ladders.set(ladder, {
      ladder, label: PHI_CORE_LADDER_LABELS[ladder], duties: [], dutyMask: 0, levels: PHI_CORE_LADDER_LEVELS[ladder],
      levelDescriptions: PHI_CORE_LADDER_LEVEL_DESCRIPTIONS[ladder], sourceLocale: null,
    });
  }
  for (const [addonId, entry] of Object.entries(getPhisAddonInstalledManifest())) {
    if ((entry.flags & PhisAddonInstallationFlag.Enabled) === 0 || !availableProviderIds.has(addonId)) continue;
    const { levels } = readPhisAddonLevels(entry.manifest.levels);
    if (levels === 0) continue;
    const duties = entry.manifest.duties ?? [];
    ladders.set(addonId, {
      ladder: addonId as PhiLadderKey,
      label: entry.manifest.name,
      duties,
      dutyMask: duties.reduce((mask, duty) => mask | (1 << duty.bit), 0),
      levels,
      levelDescriptions: entry.manifest.levelDescriptions ?? {},
      sourceLocale: entry.manifest.sourceLocale ?? null,
    });
  }
  return ladders;
}

/** The counting ladders as the contract's readers take them (`readPhiLadderGrant`, `readPhiTeamGrants`). */
export function phiKnownLadders(ladders: ReadonlyMap<string, PhiCountingLadder>): PhisKnownLadders {
  return new Map([...ladders].map(([key, ladder]) => [key, { levels: ladder.levels, duties: new Set(ladder.duties.map((duty) => duty.bit)) }]));
}

/** What one origin's level amounts to on a ladder: the highest offered level not above it (`phisEffectiveLadderLevel`). */
export function phiEffectiveOriginLevel(level: number, ladder: Pick<PhiCountingLadder, "levels">) {
  return phisEffectiveLadderLevel(level, ladder.levels);
}

/**
 * The viewer's `levelClaims`: per counting ladder the maximum level and the union of duties over every origin
 * (`combinePhiLadderStandings`), each origin's level counted as the highest level the ladder offers not above it,
 * duties narrowed to the bits the manifest declares. Nobody who is not Staff (`coreRoleFlags`, effective, 0)
 * holds a level. The Admin and Manager rules are not folded in; the evaluators in `@phis/contracts/access` apply
 * them.
 */
export function projectPhiViewerLevelClaims(
  rows: readonly Pick<PhiLadderStandingRow, "ladder_key" | "level" | "duties">[],
  ladders: ReadonlyMap<string, PhiCountingLadder>,
  coreRoleFlags: number,
): PhiViewerLevelClaim[] {
  if (coreRoleFlags === 0) return [];
  const byLadder = new Map<string, { level: number; duties: number }[]>();
  for (const row of rows) {
    const ladder = ladders.get(row.ladder_key);
    if (!ladder) continue;
    byLadder.set(row.ladder_key, [
      ...(byLadder.get(row.ladder_key) ?? []),
      { level: phiEffectiveOriginLevel(row.level, ladder), duties: row.duties },
    ]);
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
 * Why a person's grants on a ladder do not count as granted, or null where they do (`PhiLadderInactiveReason`).
 * One rule for the holders list and for a person's standing: not Staff or a disabled membership first, then a
 * missing Area role, then a level the ladder no longer offers (`granted` above what `effective` counts).
 */
export function phiLadderInactiveReason(input: {
  enabled: boolean;
  /** The person's effective Core role flags, own and Teams'. */
  roleFlags: number;
  ladder: Pick<PhiCountingLadder, "ladder">;
  /** The origins' levels as granted. */
  granted: { level: number };
  /** The origins' levels each counted as the highest level the ladder offers not above it. */
  effective: number;
}): PhiLadderInactiveReason | null {
  if (!input.enabled || input.roleFlags === 0) return "staff";
  if (!holdsPhiLadderRequiredRole(input.ladder.ladder, input.roleFlags)) return "role";
  return input.granted.level > input.effective ? "level" : null;
}

/**
 * Everything one person holds on a Site with its origins (`PhiUserStanding`): what user administration and a
 * ladder's grant page show ("Accountant through Team Accounting"). Only counting ladders; the Admin's
 * standing on every ladder is read from `coreRoles.flags`, not listed. Each origin states the level it was
 * granted; the ladder's `level` is the effective one -- origins counted as the highest offered level not above
 * them, and 0 for somebody who is not Staff (no Core role at all).
 */
export function projectPhiUserStanding(input: {
  userId: number;
  /** Whether the person's membership of the Site is enabled. */
  enabled: boolean;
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
  const roleFlags = roleOrigins.reduce((flags, entry) => flags | entry.flags, 0);
  const ladders: PhiLadderStanding[] = [];
  // Staff: any Core role, own or a Team's (`isPhiSiteStaff`); nobody else holds a level.
  const staff = roleOrigins.length > 0;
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
    const counted = combinePhiLadderStandings(origins.map((origin) => ({ level: phiEffectiveOriginLevel(origin.level, ladder), duties: origin.duties })));
    const combined = staff ? counted : { level: 0, duties: 0 };
    const reasonLevel = counted.level;
    ladders.push({
      ladder: ladder.ladder,
      level: combined.level,
      duties: combined.duties & ladder.dutyMask,
      inactiveReason: phiLadderInactiveReason({
        enabled: input.enabled, roleFlags, ladder, granted: combinePhiLadderStandings(origins), effective: reasonLevel,
      }),
      origins,
    });
  }
  return {
    userId: input.userId,
    coreRoles: { flags: roleFlags, origins: roleOrigins },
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
  | "manager_is_admins"
  | "role_required"
  | "level_not_offered"
  | "not_staff";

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
 *
 * What is granted must fit the ladder and the person, whoever grants -- the operator too: a level the ladder
 * offers (`level_not_offered`), to somebody who is Staff (`targetIsStaff`: an enabled member with any Core role,
 * their own or a Team's; customers hold no level: `not_staff`), and on a ladder that needs an Area role
 * (`PHI_CORE_LADDER_ROLES`) to somebody holding it (`targetRoleFlags`, their effective Core roles:
 * `role_required`). Taking a grant back is always allowed; one whose holder later stops being Staff or loses the
 * role stays and counts for nothing, one whose level the ladder stops offering counts as the highest offered
 * level below it.
 */
export function decidePhiLadderGrant(input: {
  actor: Pick<PhiAccessSubject, "roleClaims" | "levelClaims">;
  actorUserId: number | null;
  targetUserId: number;
  /** The person's effective Core role flags on the Site, their own claim OR their Teams'. */
  targetRoleFlags: number;
  /** Whether the person is Staff on the Site (`isPhiSiteStaff`). */
  targetIsStaff: boolean;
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
  const standing = decidePhiLadderGrantStanding(input);
  if (!standing.allowed) return standing;
  if (input.after && !isPhisLadderLevelOffered(ladder.levels, input.after.level)) {
    return { allowed: false, reason: "level_not_offered" };
  }
  if (input.after && !input.targetIsStaff) return { allowed: false, reason: "not_staff" };
  if (input.after && !holdsPhiLadderRequiredRole(input.ladder, input.targetRoleFlags)) {
    return { allowed: false, reason: "role_required" };
  }
  return { allowed: true };
}

/** Who may change the grant at all, before what it is granted to is asked (`decidePhiLadderGrant`). */
function decidePhiLadderGrantStanding(input: {
  actor: Pick<PhiAccessSubject, "roleClaims" | "levelClaims">;
  actorUserId: number | null;
  targetUserId: number;
  ladder: PhiLadderKey;
  before: Pick<PhiLadderGrant, "level" | "duties"> | null;
  after: Pick<PhiLadderGrant, "level" | "duties"> | null;
}): { allowed: true } | { allowed: false; reason: PhiGrantRefusal } {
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
 * changes no other ladder's entry. The contract reader (`readPhiTeamGrants`) has already refused Admin,
 * Maintainer and Staff bits and a level above Editor. Nobody changes a Team they stand in: that would be granting
 * themselves (the Admin holds everything already and is let through).
 *
 * An entry set or changed names a `maxLevel` the ladder offers (`level_not_offered` with the ladder), and on a
 * ladder that needs an Area role (`PHI_CORE_LADDER_ROLES`) needs a Team carrying that role
 * (`after.coreRoleFlags`), whoever writes -- the operator too: `role_required` with the ladder. An entry left as
 * it was stays when the Team's role goes or the ladder stops offering its level; it counts for nothing, or as the
 * highest offered level below it, then, as a person's grant does.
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
  const touched = touchedPhiTeamLadders(input.before, input.after);
  const standing = decidePhiTeamGrantsStanding(input, touched);
  if (!standing.allowed) return standing;
  for (const grant of input.after.ladders) {
    const ladder = input.ladders.get(grant.ladder);
    if (touched.has(grant.ladder) && ladder && !isPhisLadderLevelOffered(ladder.levels, grant.maxLevel)) {
      return { allowed: false, reason: "level_not_offered", ladder: grant.ladder };
    }
    if (touched.has(grant.ladder) && !holdsPhiLadderRequiredRole(grant.ladder, input.after.coreRoleFlags)) {
      return { allowed: false, reason: "role_required", ladder: grant.ladder };
    }
  }
  return { allowed: true };
}

/** The ladders whose Team entry `after` adds, changes or removes against `before`. */
function touchedPhiTeamLadders(before: PhiTeamGrants, after: PhiTeamGrants) {
  const key = (grant: PhiTeamGrants["ladders"][number]) => JSON.stringify({
    ladder: grant.ladder,
    maxLevel: grant.maxLevel,
    duties: [...grant.duties].sort((a, b) => a.duty - b.duty),
  });
  const touched = new Set<string>();
  for (const grant of before.ladders) {
    const now = after.ladders.find((entry) => entry.ladder === grant.ladder);
    if (!now || key(now) !== key(grant)) touched.add(grant.ladder);
  }
  for (const grant of after.ladders) {
    if (!before.ladders.some((entry) => entry.ladder === grant.ladder)) touched.add(grant.ladder);
  }
  return touched;
}

/** Who may change the Team's grants at all, before what the Team carries is asked (`decidePhiTeamGrants`). */
function decidePhiTeamGrantsStanding(
  input: {
    actor: Pick<PhiAccessSubject, "roleClaims" | "levelClaims">;
    actorUserId: number | null;
    actorIsMember: boolean;
    before: PhiTeamGrants;
    after: PhiTeamGrants;
  },
  touched: ReadonlySet<string>,
): { allowed: true } | { allowed: false; reason: PhiGrantRefusal; ladder?: string } {
  if (input.actorUserId === null) return { allowed: true };
  if (isPhiSiteAdmin(input.actor)) return { allowed: true };
  if (input.actorIsMember) return { allowed: false, reason: "self" };
  if (input.before.coreRoleFlags !== input.after.coreRoleFlags) return { allowed: false, reason: "not_permitted" };
  for (const ladder of touched) {
    if (!isPhiLadderManager(input.actor, ladder as PhiLadderKey)) return { allowed: false, reason: "not_permitted", ladder };
  }
  return { allowed: true };
}
