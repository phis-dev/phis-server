import "server-only";

import type { PoolClient } from "pg";

import {
  getPhiViewerDuties,
  getPhiViewerLevel,
  isPhiLadderKey,
  type PhiAccessSubject,
  type PhiLadderKey,
} from "@phis/contracts/access";
import { canPhiCoreRolesEnterArea, type PhiCmsAreaKey } from "@phis/contracts/cms";
import { meetsPhisLevelRequirement, readPhisAddonLevels, readPhisLevelName, type PhisLevelRequirement } from "@phis/contracts/levels";

import type { PhisAddonManifestV1, PhisLevelsCapabilityV1 } from "./contract.ts";
import { projectPhiViewerLevelClaims, type PhiCountingLadder } from "./ladders.ts";
import { getEffectiveUserSiteAuthorization } from "@/db/user-site-memberships";

/**
 * What one person holds on a Site, as the level evaluators read it: effective Core roles (their own and
 * their Teams') and level claims. A disabled membership holds nothing, so it is the empty subject.
 */
export type PhisActingSubject = Required<Pick<PhiAccessSubject, "authenticated" | "roleClaims" | "levelClaims">> & {
  enabled: boolean;
  coreRoleFlags: number;
};

const NOBODY: PhisActingSubject = Object.freeze({
  authenticated: false,
  enabled: false,
  coreRoleFlags: 0,
  roleClaims: [],
  levelClaims: [],
});

/**
 * The acting subject of one person on a Site, from one read of their authorization snapshot.
 *
 * `ownLadder` is the ladder of the Add-on that is running and asking: it counts whatever the Site's list of
 * counting ladders says (the Add-on would not be running otherwise), with the duty bits its manifest declares.
 */
export async function readPhisActingSubject(
  siteId: number,
  userId: number,
  ownLadder?: PhiCountingLadder,
  /** The client of a transaction the caller holds. */
  db?: Pick<PoolClient, "query">,
): Promise<PhisActingSubject> {
  return phisActingSubjectWithLadder(await getEffectiveUserSiteAuthorization(userId, siteId, db), ownLadder);
}

/** `readPhisActingSubject` for a caller that already read the authorization snapshot. */
export function phisActingSubjectWithLadder(
  role: Parameters<typeof phisActingSubjectOf>[0] & { ladderRows?: Parameters<typeof projectPhiViewerLevelClaims>[0] },
  ownLadder?: PhiCountingLadder,
): PhisActingSubject {
  const subject = phisActingSubjectOf(role);
  if (!ownLadder || !subject.enabled || subject.levelClaims.some((claim) => claim.ladder === ownLadder.ladder)) {
    return subject;
  }
  return {
    ...subject,
    levelClaims: [
      ...subject.levelClaims,
      ...projectPhiViewerLevelClaims(role.ladderRows ?? [], new Map([[ownLadder.ladder, ownLadder]]), subject.coreRoleFlags),
    ],
  };
}

/** The same, from a snapshot the caller already holds (the request actor, a guard's context). */
export function phisActingSubjectOf(role: {
  enabled: boolean;
  coreRoleFlags: number;
  roleClaims: PhiAccessSubject["roleClaims"];
  levelClaims: PhiAccessSubject["levelClaims"];
}): PhisActingSubject {
  if (!role.enabled) return NOBODY;
  return {
    authenticated: true,
    enabled: true,
    coreRoleFlags: role.coreRoleFlags,
    roleClaims: role.roleClaims ?? [],
    levelClaims: role.levelClaims ?? [],
  };
}

export type PhisAreaAdmission =
  | { admitted: true }
  | { admitted: false; reason: "area" | "requires" };

/**
 * Whether a person acting may reach a route or a command that names `area` and `requires`, decided before the
 * handler runs (SERVER_ADDONS.md, "Areas and levels"): their effective Core roles enter the Area (the
 * registry's `admits`, the Admin entering every Area), and they meet one condition of `requires` (the Admin
 * holding every level and duty, a Manager every duty of theirs). A level never opens an Area, and an Area
 * never stands in for a level. A route in Public or the App names no requirement and asks only the Area.
 */
export function decidePhisAreaAdmission(
  subject: PhisActingSubject,
  area: PhiCmsAreaKey,
  requires: PhisLevelRequirement | undefined,
): PhisAreaAdmission {
  if (!canPhiCoreRolesEnterArea(area, { authenticated: subject.authenticated, coreRoleFlags: subject.coreRoleFlags })) {
    return { admitted: false, reason: "area" };
  }
  if (requires !== undefined && !meetsPhisLevelRequirement(subject, requires)) {
    return { admitted: false, reason: "requires" };
  }
  return { admitted: true };
}

/**
 * `levels:v1` for one request: what the acting person holds on the Add-on's own ladder (the default) or on a
 * Core ladder. Another Add-on's ladder is refused with an error, as an undeclared query is. Nobody acting
 * answers null, false and 0. The subject is read at most once, on the first question.
 */
export function buildPhisAddonLevelsCapability(input: {
  addonId: string;
  actorUserId: number | null;
  readSubject: () => Promise<PhisActingSubject>;
}): PhisLevelsCapabilityV1 {
  const own = input.addonId as PhiLadderKey;

  function ladderOf(ladder: PhiLadderKey | undefined): PhiLadderKey {
    const key = ladder ?? own;
    if (!isPhiLadderKey(key) || (key !== own && !key.startsWith("@phis/server/core:"))) {
      throw new Error(`${input.addonId} asked levels:v1 about ${String(key)}, which is not its own ladder.`);
    }
    return key;
  }

  return Object.freeze({
    async level(ladder) {
      const key = ladderOf(ladder);
      if (input.actorUserId == null) return null;
      return readPhisLevelName(getPhiViewerLevel(await input.readSubject(), key));
    },
    async hasDuty(duty, ladder) {
      const key = ladderOf(ladder);
      if (input.actorUserId == null || !Number.isInteger(duty) || duty < 0 || duty > 4) return false;
      return (getPhiViewerDuties(await input.readSubject(), key) & (1 << duty)) !== 0;
    },
    async duties(ladder) {
      const key = ladderOf(ladder);
      if (input.actorUserId == null) return 0;
      return getPhiViewerDuties(await input.readSubject(), key);
    },
  } satisfies PhisLevelsCapabilityV1);
}

/**
 * An Add-on's own ladder as its manifest declares it, for `readPhisActingSubject`. Without `levels` it offers
 * nothing, so nobody holds a level on it.
 */
export function phisOwnLadderOf(
  manifest: Pick<PhisAddonManifestV1, "addonId" | "packageName" | "duties" | "levels" | "levelDescriptions" | "sourceLocale">,
): PhiCountingLadder {
  const duties = manifest.duties ?? [];
  return {
    ladder: manifest.addonId as PhiLadderKey,
    label: manifest.packageName,
    duties,
    dutyMask: duties.reduce((mask, duty) => mask | (1 << duty.bit), 0),
    levels: readPhisAddonLevels(manifest.levels).levels,
    levelDescriptions: manifest.levelDescriptions ?? {},
    sourceLocale: manifest.sourceLocale ?? null,
  };
}
