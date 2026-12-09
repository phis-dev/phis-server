import type { Pool } from "pg";

import { PHI_BASE_ROLE_OPTIONS, PHI_TEAM_GRANTABLE_ROLE_MASK, isPhiLadderKey, type PhiLadderKey } from "@phis/contracts/access";
import {
  isPhisLadderLevelOffered,
  phisAddonKnownLadders,
  readPhiLadderGrant,
  readPhiTeamGrants,
  type PhiTeamLadderGrant,
  type PhisKnownLadder,
  type PhisKnownLadders,
} from "@phis/contracts/levels";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";
import { PhisAddonInstallationFlag } from "@phis/contracts/addon";

import {
  isPhiSiteStaff,
  loadPhiGroupKind,
  loadPhiLadderGrants,
  loadPhiTeamGrants,
  readPhiEffectiveCoreRoleFlags,
  readPhiLadderStandingRows,
  readPhiTeamCoreRoleRows,
  removePhiLadderGrant,
  writePhiLadderGrant,
  writePhiTeamGrants,
} from "../db/ladder-grants.mts";
import { PHI_CORE_LADDER_LEVELS, PHI_CORE_LADDERS, holdsPhiLadderRequiredRole } from "../lib/authorization.ts";
import { validatePhisAddonManifest } from "../lib/addons/manifest.ts";
import { readAddonDesiredStateForChange } from "./addons.mts";

type FlagMap = Map<string, string | boolean>;

/**
 * `phis grant`: levels, duties and Team grants from the command line -- the operator's way to appoint the
 * first Admin-free standing and to script a Site's grants anew (AUTHORIZATION.md, "Granting"). The operator
 * stands above the Admin: none of the route rules of who may grant what apply, but the model's own do -- a
 * level is one the ladder offers (`PHI_CORE_LADDER_LEVELS`, an Add-on's manifest `levels`; an Add-on without
 * `levels` has no ladder), a duty one the Add-on declares, a person granted a level is Staff (customers hold no
 * level), a Team carries no Admin, Maintainer or Manager, and a level on a Core ladder goes only to whoever holds
 * its Area role (`PHI_CORE_LADDER_ROLES`): a person holding it, their own or a Team's, a Team carrying it.
 */
export const PHIS_GRANT_USAGE = `Use:
  phis grant show   --site <site key> --user <id|email>
  phis grant set    --site <site key> --user <id|email> --ladder <@scope/name> --level member|author|editor|manager [--duties <bit,...>]
  phis grant remove --site <site key> --user <id|email> --ladder <@scope/name>
  phis grant team   --site <site key> --group <id> [--core-roles <role,...>|none]
                    [--ladder <@scope/name> --max-level member|author|editor [--duty <bit>:<team level> ...]]
                    [--remove-ladder <@scope/name>]`;

const LEVELS: Readonly<Record<string, number>> = { member: 1, author: 3, editor: 7, manager: 15 };

function flag(flags: FlagMap, name: string) {
  const value = flags.get(name);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function required(flags: FlagMap, name: string) {
  const value = flag(flags, name);
  if (!value) throw new Error(`Missing --${name}.\n${PHIS_GRANT_USAGE}`);
  return value;
}

async function site(pool: Pool, key: string) {
  const row = (await pool.query<{ id: number; key: string }>("SELECT id, key FROM phis.sites WHERE key = $1", [key.toLowerCase()])).rows[0];
  if (!row) throw new Error(`Site ${key} does not exist.`);
  return row;
}

async function member(pool: Pool, siteId: number, who: string) {
  const { rows } = await pool.query<{ user_id: number }>(
    /^\d+$/u.test(who)
      ? `SELECT user_id FROM phis.user_site_memberships WHERE site_id = $1 AND user_id = $2::int`
      : `SELECT membership.user_id FROM phis.user_site_memberships membership
         JOIN phis.user_emails email ON email.user_id = membership.user_id
         WHERE membership.site_id = $1 AND email.email_normalized = lower($2)`,
    [siteId, who],
  );
  if (!rows[0]) throw new Error(`${who} is not a member of this Site.`);
  return rows[0].user_id;
}

/**
 * Core's own ladders, which declare no duties, and the ladders of the installed, enabled Add-ons this release
 * can read, with the levels each offers and the duty bits each declares. An Add-on whose stored manifest predates
 * the current contract is offline, and one without `levels` has no ladder: neither has one to grant on.
 */
function installedLadders(root: string): PhisKnownLadders {
  return new Map([
    ...PHI_CORE_LADDERS.map((ladder): [string, PhisKnownLadder] => [ladder, { levels: PHI_CORE_LADDER_LEVELS[ladder], duties: new Set() }]),
    ...readAddonDesiredStateForChange(root).state.addons
      .filter((entry) => (entry.flags & PhisAddonInstallationFlag.Enabled) !== 0 && validatePhisAddonManifest(entry.manifest).manifest !== null)
      .flatMap((entry) => [...phisAddonKnownLadders(entry.manifest)]),
  ]);
}

/** Refuses a level the ladder does not offer, as the grant routes answer `level_not_offered`. */
function requireOffered(ladders: PhisKnownLadders, ladder: string, level: number) {
  const known = ladders.get(ladder);
  if (known && !isPhisLadderLevelOffered(known.levels, level)) {
    throw new Error(`${ladder} does not offer level ${level}; it offers ${known.levels} (PhisLadderLevels flags: Member 1, Author 2, Editor 4, Manager 8).`);
  }
}

function level(name: string | undefined, what: string) {
  const value = name ? LEVELS[name.toLowerCase()] : undefined;
  if (!value) throw new Error(`${what} must be member, author, editor or manager.`);
  return value;
}

function dutyMask(list: string | undefined) {
  return (list ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)
    .reduce((mask, entry) => {
      const bit = Number(entry);
      if (!Number.isInteger(bit) || bit < 0 || bit > 4) throw new Error(`--duties takes duty bits 0 to 4, not "${entry}".`);
      return mask | (1 << bit);
    }, 0);
}

function roleFlags(list: string) {
  if (list === "none") return 0;
  return list.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean).reduce((flags, key) => {
    const option = PHI_BASE_ROLE_OPTIONS.find((entry) => entry.value === key);
    if (!option) throw new Error(`--core-roles names "${key}", which is no Core role.`);
    return flags | option.flag;
  }, 0);
}

async function withClient<T>(pool: Pool, body: (client: import("pg").PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await body(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function runPhisGrantCommand(
  root: string,
  pool: Pool,
  command: string | undefined,
  flags: FlagMap,
  lists: Map<string, string[]>,
): Promise<{ data: Record<string, unknown>; lines: string[] }> {
  const selected = await site(pool, required(flags, "site"));
  if (command === "show") {
    const userId = await member(pool, selected.id, required(flags, "user"));
    const [grants, teamRoles, standing] = await Promise.all([
      loadPhiLadderGrants(pool, selected.id, userId),
      readPhiTeamCoreRoleRows(pool, selected.id, userId),
      readPhiLadderStandingRows(pool, selected.id, userId),
    ]);
    return {
      data: { site: selected.key, userId, grants, teamCoreRoles: teamRoles, standing },
      lines: standing.length === 0 && teamRoles.length === 0
        ? [`User ${userId} holds no level and no Team role at ${selected.key}.`]
        : [
          ...teamRoles.map((row) => `Core roles ${row.role_flags} through Team ${row.group_name} (#${row.group_id})`),
          ...standing.map((row) => `${row.ladder_key}  level ${row.level}  duties ${row.duties}  ${row.group_id === null ? "own grant" : `through Team ${row.group_name} (#${row.group_id})`}`),
        ],
    };
  }
  if (command === "set" || command === "remove") {
    const userId = await member(pool, selected.id, required(flags, "user"));
    const ladder = required(flags, "ladder");
    if (!isPhiLadderKey(ladder)) throw new Error("--ladder must be a ladder key such as @scope/name.");
    if (command === "remove") {
      const changed = await removePhiLadderGrant(pool, { siteId: selected.id, userId, ladder });
      return { data: { site: selected.key, userId, ladder, changed }, lines: [changed ? `Removed ${ladder} from user ${userId}.` : `No change: user ${userId} held no grant on ${ladder}.`] };
    }
    const known = installedLadders(root);
    const read = readPhiLadderGrant(
      { ladder, level: level(flag(flags, "level"), "--level"), duties: dutyMask(flag(flags, "duties")) },
      known,
    );
    if (!read.grant) throw new Error(read.issues.join("\n"));
    requireOffered(known, ladder, read.grant.level);
    if (!await isPhiSiteStaff(pool, selected.id, userId)) {
      throw new Error(`User ${userId} is not Staff on ${selected.key} (no Core role, own or a Team's); customers hold no level.`);
    }
    if (!holdsPhiLadderRequiredRole(ladder, await readPhiEffectiveCoreRoleFlags(pool, selected.id, userId))) {
      throw new Error(`User ${userId} does not hold the Area role ${ladder} needs; grant the role first.`);
    }
    const changed = await writePhiLadderGrant(pool, { siteId: selected.id, userId, grant: read.grant, grantedByUserId: null });
    return { data: { site: selected.key, userId, grant: read.grant, changed }, lines: [changed ? `Granted ${ladder} level ${read.grant.level}, duties ${read.grant.duties} to user ${userId}.` : "No change."] };
  }
  if (command === "team") {
    const groupId = Number(required(flags, "group"));
    const group = Number.isSafeInteger(groupId) && groupId > 0 ? await loadPhiGroupKind(pool, selected.id, groupId) : null;
    if (!group) throw new Error(`Group ${String(flags.get("group"))} does not exist on ${selected.key}.`);
    if (group.kind !== PhiSiteGroupKind.Team) throw new Error(`${group.name} is not a Team; only a Team carries grants.`);
    const before = await loadPhiTeamGrants(pool, selected.id, groupId);
    const coreRoles = flag(flags, "core-roles");
    const ladder = flag(flags, "ladder");
    const removeLadder = flag(flags, "remove-ladder");
    if (coreRoles === undefined && ladder === undefined && removeLadder === undefined) {
      return { data: { site: selected.key, team: before }, lines: [JSON.stringify(before, null, 2)] };
    }
    let ladders: PhiTeamLadderGrant[] = [...before.ladders];
    if (removeLadder) ladders = ladders.filter((entry) => entry.ladder !== removeLadder);
    if (ladder) {
      const duties = (lists.get("duty") ?? []).map((entry) => {
        const [bit, name] = entry.split(":");
        return { duty: Number(bit), minTeamLevel: level(name, `--duty ${entry}: the team level`) };
      });
      ladders = [
        ...ladders.filter((entry) => entry.ladder !== ladder),
        { ladder: ladder as PhiLadderKey, maxLevel: level(flag(flags, "max-level"), "--max-level") as PhiTeamLadderGrant["maxLevel"], duties: duties as PhiTeamLadderGrant["duties"] },
      ];
    }
    const flagsValue = coreRoles === undefined ? before.coreRoleFlags : roleFlags(coreRoles);
    if ((flagsValue & ~PHI_TEAM_GRANTABLE_ROLE_MASK) !== 0) throw new Error("A Team never carries Admin, Maintainer or Staff.");
    // The entry this call sets needs a Team carrying its Area role; entries left as they were stay as they are.
    if (ladder && !holdsPhiLadderRequiredRole(ladder, flagsValue)) {
      throw new Error(`${group.name} does not carry the Area role ${ladder} needs; give the Team the role first (--core-roles).`);
    }
    const known = installedLadders(root);
    const read = readPhiTeamGrants({ groupId, coreRoleFlags: flagsValue, ladders }, known);
    if (!read.grants) throw new Error(read.issues.join("\n"));
    // The entry this call sets names a level its ladder offers; entries left as they were stay as they are.
    const set = ladder ? read.grants.ladders.find((entry) => entry.ladder === ladder) : undefined;
    if (set) requireOffered(known, set.ladder, set.maxLevel);
    const result = await withClient(pool, (client) =>
      writePhiTeamGrants(client, { siteId: selected.id, grants: read.grants!, grantedByUserId: null }));
    const after = await loadPhiTeamGrants(pool, selected.id, groupId);
    return { data: { site: selected.key, team: after, changed: result.changed }, lines: [result.changed ? `Team ${group.name} now carries:` : "No change.", JSON.stringify(after, null, 2)] };
  }
  throw new Error(PHIS_GRANT_USAGE);
}
