import type { Pool, PoolClient } from "pg";

import {
  PHI_CORE_ROLE_PROVIDER_ID,
  PHI_LADDER_DUTY_MASK,
  PHI_TEAM_GRANTABLE_ROLE_MASK,
  type PhiLadderKey,
} from "@phis/contracts/access";
import type {
  PhiLadderGrant,
  PhiTeamDutyGrant,
  PhiTeamGrants,
  PhiTeamLadderGrant,
} from "@phis/contracts/levels";
import { PhiSiteGroupKind, type PhiGroupMembershipFlagValue } from "@phis/contracts/site-groups";

import { USER_SITE_FLAG_DISABLED } from "../lib/user-site-flags.ts";

/**
 * Levels, duties and Team grants: what Core stores of the 0.12 role model, and the SQL every reader of it
 * shares (AUTHORIZATION.md, "Levels and duties" and "Teams").
 *
 * Two building blocks carry the model into every query that needs it, so no reader decides differently:
 *
 * - `phiEffectiveCoreRoleFlagsSql`: a person's Core role flags on a Site, their own claim OR the flags of
 *   every Team they stand in. Whoever reads Core roles in SQL -- the session's assurance, threads, user
 *   administration, notices, pickers -- reads them through it.
 * - `phiLadderStandingRowsSql`: what a person holds on each ladder, one row per origin (their own grant,
 *   and each Team grant at `min(maxLevel, teamLevel)`), which the viewer's `levelClaims`, the user list's
 *   ladder filter and the origin projection all fold the same way.
 *
 * A group counts as a Team only while it is of kind Team and in service, and a membership counts toward a
 * Team only while it is valid and was written by the group's own provider (`source_provider_id =
 * provider_id`): an assertion of a Directory source puts nobody into a Team's rights. Plain `.mts` with the
 * queryable passed in, so the CLI (`phis grant`) shares it with the server.
 */

type Queryable = Pick<Pool | PoolClient, "query">;

const TEAM_KIND = PhiSiteGroupKind.Team;

/**
 * The Teams one person stands in on a Site, with their level in each: `group_id`, `group_name`,
 * `team_level` (the union of their valid memberships, which for cumulative levels is the highest).
 */
export function phiTeamMembershipRowsSql(siteRef: string, userRef: string) {
  return `SELECT team.id AS group_id, team.name AS group_name, bit_or(member.membership_flags)::int AS team_level
     FROM phis.site_group_members member
     JOIN phis.site_groups team ON team.id = member.group_id AND team.site_id = member.site_id
     WHERE member.site_id = ${siteRef} AND member.user_id = ${userRef}
       AND team.kind = ${TEAM_KIND}
       AND team.retired_at IS NULL
       AND member.source_provider_id = team.provider_id
       AND (member.valid_until IS NULL OR member.valid_until > NOW())
     GROUP BY team.id, team.name`;
}

/**
 * The Core role flags one person holds through Teams on a Site, as an integer expression -- parenthesised,
 * because PostgreSQL gives `|` and `&` the same precedence: embedded bare in `own | team`, the mask would
 * apply to the person's own flags too and take their Admin and Maintainer away.
 */
export function phiTeamCoreRoleFlagsSql(siteRef: string, userRef: string) {
  return `(COALESCE((
       SELECT bit_or(team_role.role_flags)
       FROM (${phiTeamMembershipRowsSql(siteRef, userRef)}) AS team_member
       JOIN phis.site_team_core_roles team_role ON team_role.group_id = team_member.group_id
     ), 0) & ${PHI_TEAM_GRANTABLE_ROLE_MASK})`;
}

/**
 * A person's effective Core role flags on a Site, as an integer expression: their own claim OR their Teams'.
 * The one place this rule is written; every SQL reader of Core roles embeds it.
 */
export function phiEffectiveCoreRoleFlagsSql(siteRef: string, userRef: string) {
  return `(COALESCE((
       SELECT own_claim.role_flags FROM phis.user_site_role_claims own_claim
       WHERE own_claim.site_id = ${siteRef} AND own_claim.user_id = ${userRef}
         AND own_claim.provider_id = '${PHI_CORE_ROLE_PROVIDER_ID}'
     ), 0) | ${phiTeamCoreRoleFlagsSql(siteRef, userRef)})`;
}

/**
 * Everybody who can hold a Core role on a Site: whoever has a role claim of their own, and whoever stands in
 * a group that carries Team roles. A superset -- `phiEffectiveCoreRoleFlagsSql` still decides -- that lets a
 * search for Staff start from the few who can be, instead of asking every member of the Site.
 */
export function phiSiteStaffCandidateIdsSql(siteRef: string) {
  return `SELECT staff_claim.user_id FROM phis.user_site_role_claims staff_claim
       WHERE staff_claim.site_id = ${siteRef} AND staff_claim.role_flags <> 0
     UNION
     SELECT staff_member.user_id FROM phis.site_team_core_roles staff_team
       JOIN phis.site_group_members staff_member
         ON staff_member.group_id = staff_team.group_id AND staff_member.site_id = staff_team.site_id
       WHERE staff_team.site_id = ${siteRef}`;
}

/** The Teams that give one person Core roles, each with the flags it gives: the origin projection's rows. */
export function phiTeamCoreRoleRowsSql(siteRef: string, userRef: string) {
  return `SELECT team_member.group_id, team_member.group_name, team_member.team_level,
            (team_role.role_flags & ${PHI_TEAM_GRANTABLE_ROLE_MASK})::int AS role_flags
     FROM (${phiTeamMembershipRowsSql(siteRef, userRef)}) AS team_member
     JOIN phis.site_team_core_roles team_role ON team_role.group_id = team_member.group_id`;
}

export type PhiTeamCoreRoleRow = {
  group_id: number;
  group_name: string;
  team_level: number;
  role_flags: number;
};

/**
 * What one person holds on each ladder of a Site, one row per origin: `ladder_key`, `level`, `duties`, and for
 * a Team grant `group_id`, `group_name` and `team_level` (NULL for the person's own grant). A Team grant gives
 * `min(max_level, team_level)` and the duties whose `min_team_level` the Team level reaches.
 */
export function phiLadderStandingRowsSql(siteRef: string, userRef: string) {
  return `SELECT own_grant.ladder_key, own_grant.level::int AS level, own_grant.duties::int AS duties,
            NULL::int AS group_id, NULL::text AS group_name, NULL::int AS team_level
     FROM phis.site_ladder_grants own_grant
     WHERE own_grant.site_id = ${siteRef} AND own_grant.user_id = ${userRef}
     UNION ALL
     SELECT team_grant.ladder_key, LEAST(team_grant.max_level, team_member.team_level)::int AS level,
            COALESCE((
              SELECT bit_or(1 << team_duty.duty)
              FROM phis.site_team_ladder_duties team_duty
              WHERE team_duty.group_id = team_grant.group_id AND team_duty.ladder_key = team_grant.ladder_key
                AND team_duty.min_team_level <= team_member.team_level
            ), 0)::int AS duties,
            team_member.group_id, team_member.group_name::text, team_member.team_level
     FROM (${phiTeamMembershipRowsSql(siteRef, userRef)}) AS team_member
     JOIN phis.site_team_ladder_grants team_grant ON team_grant.group_id = team_member.group_id`;
}

export type PhiLadderStandingRow = {
  ladder_key: string;
  level: number;
  duties: number;
  group_id: number | null;
  group_name: string | null;
  team_level: number | null;
};

export async function readPhiLadderStandingRows(db: Queryable, siteId: number, userId: number) {
  const { rows } = await db.query<PhiLadderStandingRow>(phiLadderStandingRowsSql("$1", "$2"), [siteId, userId]);
  return rows;
}

export async function readPhiTeamCoreRoleRows(db: Queryable, siteId: number, userId: number) {
  const { rows } = await db.query<PhiTeamCoreRoleRow>(phiTeamCoreRoleRowsSql("$1", "$2"), [siteId, userId]);
  return rows;
}

/** One person's Core role flags through Teams on a Site, as `phiTeamCoreRoleFlagsSql` reads them. */
export async function readPhiTeamCoreRoleFlags(db: Queryable, siteId: number, userId: number) {
  const { rows } = await db.query<{ flags: number }>(
    `SELECT (${phiTeamCoreRoleFlagsSql("$1", "$2")})::int AS flags`,
    [siteId, userId],
  );
  return rows[0]?.flags ?? 0;
}

/** One person's effective Core role flags on a Site (`phiEffectiveCoreRoleFlagsSql`). */
export async function readPhiEffectiveCoreRoleFlags(db: Queryable, siteId: number, userId: number) {
  const { rows } = await db.query<{ flags: number }>(
    `SELECT ${phiEffectiveCoreRoleFlagsSql("$1", "$2")}::int AS flags`,
    [siteId, userId],
  );
  return rows[0]?.flags ?? 0;
}

/**
 * Whether one person is Staff on a Site: an enabled member holding at least one Core role, their own or a
 * Team's (`Staff` itself only ever their own: a Team never carries it, joining one makes the account Staff). Who a Team's Manager may admit, and whether an accepted invitation joins
 * the Team or becomes a request to the Site's Maintainer and Admin.
 */
export async function isPhiSiteStaff(db: Queryable, siteId: number, userId: number) {
  const { rows } = await db.query<{ staff: boolean }>(
    `SELECT (${phiEffectiveCoreRoleFlagsSql("membership.site_id", "membership.user_id")}) <> 0 AS staff
     FROM phis.user_site_memberships membership
     WHERE membership.site_id = $1 AND membership.user_id = $2
       AND (membership.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0`,
    [siteId, userId],
  );
  return rows[0]?.staff === true;
}

/** Whether a Team carries anything: Core roles or a ladder grant. Putting such a Team back is the Admin's. */
export async function phiTeamCarriesGrants(db: Queryable, siteId: number, groupId: number) {
  const { rows } = await db.query<{ carries: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM phis.site_team_core_roles WHERE site_id = $1 AND group_id = $2)
         OR EXISTS (SELECT 1 FROM phis.site_team_ladder_grants WHERE site_id = $1 AND group_id = $2) AS carries`,
    [siteId, groupId],
  );
  return rows[0]?.carries === true;
}

/* ------------------------------------------------------------------------------------------------ */
/* Revisions                                                                                         */
/* ------------------------------------------------------------------------------------------------ */

/**
 * Revokes the member tokens of those of these people who hold no Core role on the Site any more, of their
 * own or through a Team: a token is a staff tool, and it does not come back with a later role. Called in the
 * transaction of every write that can take a role away.
 */
export async function revokePhiMemberTokensWithoutCoreRole(
  db: Queryable,
  input: { siteId: number; userIds: readonly number[] },
) {
  if (input.userIds.length === 0) return;
  await db.query(
    `UPDATE phis.user_site_tokens AS token
     SET revoked_at = NOW()
     WHERE token.site_id = $1 AND token.user_id = ANY($2::int[]) AND token.revoked_at IS NULL
       AND ${phiEffectiveCoreRoleFlagsSql("token.site_id", "token.user_id")} = 0`,
    [input.siteId, [...input.userIds]],
  );
}

/**
 * Moves the authorization revision of one person on a Site, so every cached viewer of theirs is read again,
 * and with `sessions` also makes their open sessions look at the Site's factor policy again: a policy scoped
 * to Core roles may reach them now, and nothing else would make them look (`0` is older than every revision).
 */
export async function bumpPhiAuthorizationRevision(
  db: Queryable,
  input: { siteId: number; userIds: readonly number[]; sessions?: boolean },
) {
  if (input.userIds.length === 0) return;
  await db.query(
    `UPDATE phis.user_site_memberships
     SET authorization_revision = authorization_revision + 1, updated_at = NOW()
     WHERE site_id = $1 AND user_id = ANY($2::int[])`,
    [input.siteId, [...input.userIds]],
  );
  await revokePhiMemberTokensWithoutCoreRole(db, input);
  if (input.sessions) {
    await db.query(
      `UPDATE phis.user_sessions SET auth_policy_revision = 0
       WHERE site_id = $1 AND user_id = ANY($2::int[]) AND revoked_at IS NULL AND auth_policy_revision <> 0`,
      [input.siteId, [...input.userIds]],
    );
  }
}

/** Every person whose standing a Team's grants reach: its valid members, whatever the source. */
export async function listPhiTeamMemberUserIds(db: Queryable, siteId: number, groupId: number) {
  const { rows } = await db.query<{ user_id: number }>(
    `SELECT DISTINCT user_id FROM phis.site_group_members
     WHERE site_id = $1 AND group_id = $2 AND (valid_until IS NULL OR valid_until > NOW())`,
    [siteId, groupId],
  );
  return rows.map((row) => row.user_id);
}

/* ------------------------------------------------------------------------------------------------ */
/* Personal grants                                                                                   */
/* ------------------------------------------------------------------------------------------------ */

export type PhiStoredLadderGrant = PhiLadderGrant & {
  grantedByUserId: number | null;
  grantedAt: string;
};

type LadderGrantRow = {
  ladder_key: string;
  level: number;
  duties: number;
  granted_by_user_id: number | null;
  granted_at: Date | string;
};

function mapLadderGrant(row: LadderGrantRow): PhiStoredLadderGrant {
  return {
    ladder: row.ladder_key as PhiLadderKey,
    level: row.level as PhiGroupMembershipFlagValue,
    duties: row.duties,
    grantedByUserId: row.granted_by_user_id,
    grantedAt: new Date(row.granted_at).toISOString(),
  };
}

/** One person's own grants on a Site, every ladder, as stored (counting or not is the reader's question). */
export async function loadPhiLadderGrants(db: Queryable, siteId: number, userId: number) {
  const { rows } = await db.query<LadderGrantRow>(
    `SELECT ladder_key, level, duties, granted_by_user_id, granted_at
     FROM phis.site_ladder_grants
     WHERE site_id = $1 AND user_id = $2
     ORDER BY ladder_key`,
    [siteId, userId],
  );
  return rows.map(mapLadderGrant);
}

export async function loadPhiLadderGrant(db: Queryable, siteId: number, userId: number, ladder: string) {
  const { rows } = await db.query<LadderGrantRow>(
    `SELECT ladder_key, level, duties, granted_by_user_id, granted_at
     FROM phis.site_ladder_grants
     WHERE site_id = $1 AND user_id = $2 AND ladder_key = $3`,
    [siteId, userId, ladder],
  );
  return rows[0] ? mapLadderGrant(rows[0]) : null;
}

/**
 * Writes one person's own grant on one ladder, replacing what was there. The person must be a member of the
 * Site (the foreign key refuses anybody else). Moves their authorization revision when anything changed.
 * Who may write it is the caller's question (`decidePhiLadderGrant`).
 */
export async function writePhiLadderGrant(
  db: Queryable,
  input: { siteId: number; userId: number; grant: PhiLadderGrant; grantedByUserId: number | null },
) {
  const { rowCount } = await db.query(
    `INSERT INTO phis.site_ladder_grants (site_id, user_id, ladder_key, level, duties, granted_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (site_id, user_id, ladder_key) DO UPDATE
       SET level = EXCLUDED.level, duties = EXCLUDED.duties,
           granted_by_user_id = EXCLUDED.granted_by_user_id, granted_at = NOW()
       WHERE (phis.site_ladder_grants.level, phis.site_ladder_grants.duties)
         IS DISTINCT FROM (EXCLUDED.level, EXCLUDED.duties)`,
    [
      input.siteId, input.userId, input.grant.ladder, input.grant.level,
      input.grant.duties & PHI_LADDER_DUTY_MASK, input.grantedByUserId,
    ],
  );
  const changed = (rowCount ?? 0) > 0;
  if (changed) await bumpPhiAuthorizationRevision(db, { siteId: input.siteId, userIds: [input.userId] });
  return changed;
}

/** Takes one person's own grant on one ladder back. */
export async function removePhiLadderGrant(db: Queryable, input: { siteId: number; userId: number; ladder: string }) {
  const { rowCount } = await db.query(
    `DELETE FROM phis.site_ladder_grants WHERE site_id = $1 AND user_id = $2 AND ladder_key = $3`,
    [input.siteId, input.userId, input.ladder],
  );
  const changed = (rowCount ?? 0) > 0;
  if (changed) await bumpPhiAuthorizationRevision(db, { siteId: input.siteId, userIds: [input.userId] });
  return changed;
}

/* ------------------------------------------------------------------------------------------------ */
/* Team grants                                                                                       */
/* ------------------------------------------------------------------------------------------------ */

/** A group as the Team grant routes need it: its kind and whether it is in service. */
export async function loadPhiGroupKind(db: Queryable, siteId: number, groupId: number) {
  const { rows } = await db.query<{ id: number; name: string; kind: number; retired_at: Date | null }>(
    `SELECT id, name, kind, retired_at FROM phis.site_groups WHERE site_id = $1 AND id = $2`,
    [siteId, groupId],
  );
  const row = rows[0];
  return row ? { id: row.id, name: row.name, kind: row.kind, retired: row.retired_at !== null } : null;
}

/**
 * The Site's Teams in service, by name: what a ladder's Manager picks a Team from for a Team grant. With
 * `roleFlags` only the Teams carrying at least one of those Core roles (a Core ladder's Area role,
 * `PHI_CORE_LADDER_ROLES`).
 */
export async function listPhiTeams(db: Queryable, siteId: number, roleFlags = 0) {
  const { rows } = await db.query<{ id: number; name: string }>(
    `SELECT team.id, team.name FROM phis.site_groups team
     WHERE team.site_id = $1 AND team.kind = ${TEAM_KIND} AND team.retired_at IS NULL
       AND ($2::int = 0 OR EXISTS (
         SELECT 1 FROM phis.site_team_core_roles team_role
         WHERE team_role.group_id = team.id AND (team_role.role_flags & ${PHI_TEAM_GRANTABLE_ROLE_MASK} & $2::int) <> 0
       ))
     ORDER BY LOWER(team.name), team.id`,
    [siteId, roleFlags],
  );
  return rows.map((row) => ({ id: row.id, name: row.name, kind: TEAM_KIND }));
}

/** Everything one Team carries, as `PhiTeamGrants` (an empty grant for a group that carries nothing). */
export async function loadPhiTeamGrants(db: Queryable, siteId: number, groupId: number): Promise<PhiTeamGrants> {
  const [roles, ladders, duties] = await Promise.all([
    db.query<{ role_flags: number }>(
      `SELECT role_flags FROM phis.site_team_core_roles WHERE site_id = $1 AND group_id = $2`,
      [siteId, groupId],
    ),
    db.query<{ ladder_key: string; max_level: number }>(
      `SELECT ladder_key, max_level FROM phis.site_team_ladder_grants
       WHERE site_id = $1 AND group_id = $2 ORDER BY ladder_key`,
      [siteId, groupId],
    ),
    db.query<{ ladder_key: string; duty: number; min_team_level: number }>(
      `SELECT duty_row.ladder_key, duty_row.duty, duty_row.min_team_level
       FROM phis.site_team_ladder_duties duty_row
       JOIN phis.site_team_ladder_grants grant_row
         ON grant_row.group_id = duty_row.group_id AND grant_row.ladder_key = duty_row.ladder_key
       WHERE grant_row.site_id = $1 AND duty_row.group_id = $2
       ORDER BY duty_row.ladder_key, duty_row.duty`,
      [siteId, groupId],
    ),
  ]);
  return {
    groupId,
    coreRoleFlags: (roles.rows[0]?.role_flags ?? 0) & PHI_TEAM_GRANTABLE_ROLE_MASK,
    ladders: ladders.rows.map((row): PhiTeamLadderGrant => ({
      ladder: row.ladder_key as PhiLadderKey,
      maxLevel: row.max_level as PhiGroupMembershipFlagValue,
      duties: duties.rows
        .filter((duty) => duty.ladder_key === row.ladder_key)
        .map((duty): PhiTeamDutyGrant => ({
          duty: duty.duty as PhiTeamDutyGrant["duty"],
          minTeamLevel: duty.min_team_level as PhiGroupMembershipFlagValue,
        })),
    })),
  };
}

function sameLadderGrant(left: PhiTeamLadderGrant | undefined, right: PhiTeamLadderGrant | undefined) {
  if (!left || !right) return left === right;
  const duties = (grant: PhiTeamLadderGrant) =>
    [...grant.duties].sort((a, b) => a.duty - b.duty).map((duty) => `${duty.duty}:${duty.minTeamLevel}`).join(",");
  return left.ladder === right.ladder && left.maxLevel === right.maxLevel && duties(left) === duties(right);
}

/**
 * Replaces what one Team carries with `grants`, the whole of it: its Core roles and every ladder. Call it
 * inside a transaction. When anything changed, every member's authorization revision moves, and when the Core
 * roles changed, their sessions look at the factor policy again. Who may write what is the caller's question
 * (`decidePhiTeamGrants`); a Team never carries Admin or Maintainer, which the table refuses as well, nor
 * Staff (every member is Staff already), which the mask drops here and the contract reader refuses.
 */
export async function writePhiTeamGrants(
  db: Queryable,
  input: { siteId: number; grants: PhiTeamGrants; grantedByUserId: number | null },
) {
  const { siteId, grants } = input;
  const groupId = grants.groupId;
  const before = await loadPhiTeamGrants(db, siteId, groupId);
  const coreRoleFlags = grants.coreRoleFlags & PHI_TEAM_GRANTABLE_ROLE_MASK;
  const rolesChanged = before.coreRoleFlags !== coreRoleFlags;
  if (rolesChanged) {
    if (coreRoleFlags === 0) {
      await db.query(`DELETE FROM phis.site_team_core_roles WHERE site_id = $1 AND group_id = $2`, [siteId, groupId]);
    } else {
      await db.query(
        `INSERT INTO phis.site_team_core_roles (group_id, site_id, role_flags, granted_by_user_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (group_id) DO UPDATE
           SET role_flags = EXCLUDED.role_flags, granted_by_user_id = EXCLUDED.granted_by_user_id, granted_at = NOW()`,
        [groupId, siteId, coreRoleFlags, input.grantedByUserId],
      );
    }
  }
  let laddersChanged = false;
  const wanted = new Map(grants.ladders.map((grant) => [grant.ladder as string, grant]));
  for (const previous of before.ladders) {
    if (!wanted.has(previous.ladder)) {
      await db.query(
        `DELETE FROM phis.site_team_ladder_grants WHERE site_id = $1 AND group_id = $2 AND ladder_key = $3`,
        [siteId, groupId, previous.ladder],
      );
      laddersChanged = true;
    }
  }
  for (const grant of grants.ladders) {
    const previous = before.ladders.find((entry) => entry.ladder === grant.ladder);
    if (sameLadderGrant(previous, grant)) continue;
    laddersChanged = true;
    await db.query(
      `INSERT INTO phis.site_team_ladder_grants (group_id, site_id, ladder_key, max_level, granted_by_user_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (group_id, ladder_key) DO UPDATE
         SET max_level = EXCLUDED.max_level, granted_by_user_id = EXCLUDED.granted_by_user_id, granted_at = NOW()`,
      [groupId, siteId, grant.ladder, grant.maxLevel, input.grantedByUserId],
    );
    await db.query(
      `DELETE FROM phis.site_team_ladder_duties WHERE group_id = $1 AND ladder_key = $2`,
      [groupId, grant.ladder],
    );
    for (const duty of grant.duties) {
      await db.query(
        `INSERT INTO phis.site_team_ladder_duties (group_id, ladder_key, duty, min_team_level) VALUES ($1, $2, $3, $4)`,
        [groupId, grant.ladder, duty.duty, duty.minTeamLevel],
      );
    }
  }
  if (rolesChanged || laddersChanged) {
    await bumpPhiAuthorizationRevision(db, {
      siteId,
      userIds: await listPhiTeamMemberUserIds(db, siteId, groupId),
      sessions: rolesChanged,
    });
  }
  return { changed: rolesChanged || laddersChanged, before };
}

/* ------------------------------------------------------------------------------------------------ */
/* Lists                                                                                             */
/* ------------------------------------------------------------------------------------------------ */

export type PhiLadderHolderRow = PhiLadderStandingRow & {
  user_id: number;
  display_name: string;
  core_role_flags: number;
  /** Whether the membership is enabled: with `core_role_flags` <> 0, whether the holder is Staff (`isPhiSiteStaff`). */
  enabled: boolean;
};

/**
 * Everybody who stands on one ladder of a Site, one row per origin, with the name they are shown under and their
 * effective Core role flags (`core_role_flags`, for a ladder that needs an Area role, and with `enabled` whether
 * they are Staff, without which nothing counts): what the ladder's grant
 * page lists. Built on `phiLadderStandingRowsSql` per member, so it folds as every other reader folds. The
 * Admin, who holds every ladder without a grant, is not listed unless granted.
 */
export async function listPhiLadderHolderRows(
  db: Queryable,
  input: { siteId: number; ladder: string; displayNameSql: (profileAlias: string) => string },
) {
  const { rows } = await db.query<PhiLadderHolderRow>(
    // Not aliased `member`: the shared SQL names its own Team memberships so, and would read itself.
    `SELECT holder.user_id, standing.*,
            COALESCE(${input.displayNameSql("profile")}, '#' || holder.user_id::text) AS display_name,
            ${phiEffectiveCoreRoleFlagsSql("holder.site_id", "holder.user_id")}::int AS core_role_flags,
            (holder.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0 AS enabled
     FROM phis.user_site_memberships holder
     CROSS JOIN LATERAL (${phiLadderStandingRowsSql("holder.site_id", "holder.user_id")}) AS standing
     LEFT JOIN phis.user_profiles profile ON profile.user_id = holder.user_id
     WHERE holder.site_id = $1 AND standing.ladder_key = $2
     ORDER BY display_name, holder.user_id, standing.group_id NULLS FIRST`,
    [input.siteId, input.ladder],
  );
  return rows;
}

/**
 * Removes every grant on one ladder, on every Site: personal and Team. What `phis addon purge` does with an
 * Add-on's ladder, since no foreign key ties a grant to the Add-on.
 */
export async function deletePhiLadderGrantsOfLadder(db: Queryable, ladder: string) {
  const personal = await db.query(`DELETE FROM phis.site_ladder_grants WHERE ladder_key = $1`, [ladder]);
  const team = await db.query(`DELETE FROM phis.site_team_ladder_grants WHERE ladder_key = $1`, [ladder]);
  return { personal: personal.rowCount ?? 0, team: team.rowCount ?? 0 };
}
