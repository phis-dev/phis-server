import "server-only";

import { mapUserAccountRow, type UserAccountRow } from "@/db/user-accounts";
import { userDisplayNameSql } from "@/db/user-profiles";
import type { PoolClient } from "pg";

import { getPool } from "@/lib/db";
import { USER_SITE_FLAG_DISABLED, isUserSiteEnabled } from "@/lib/user-site-flags";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";
import { phisOfferedLadderLevels } from "@phis/contracts/levels";

import { holdsPhiLadderRequiredRole, PHI_CORE_ROLE_PROVIDER_ID, readPhiLadderRequiredRoleFlags } from "@/lib/authorization";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";
import { phiEffectiveCoreRoleFlagsSql, phiLadderStandingRowsSql, phiSiteStaffCandidateIdsSql } from "@/db/ladder-grants.mts";
import { phiEffectiveOriginLevel, type PhiCountingLadder } from "@/lib/addons/ladders";
import { PHI_NESTED_CONNECTION_KEY } from "@/db/site-group-nesting.mts";
import { findPhisCustomerNumberHolders } from "@/db/customer-numbers.mts";

/**
 * `staff`: holds at least one Core role, their own or a Team's (effective flags not 0); `customer`: holds
 * none.
 */
export type AdminUserAccountType = "staff" | "customer";
export type AdminUserSortKey = "name" | "email" | "accountType" | "enabled" | "createdAt" | "lastLoginAt";
export type AdminUserSortOrder = "ascend" | "descend";

/**
 * What one person holds on one ladder that counts on the Site: the effective level, as the viewer's `levelClaims`
 * count it -- the highest over their own grant and every Team, each counted as the highest level the ladder offers
 * not above it -- and nothing for somebody who is not Staff or lacks the Area role a Core ladder needs
 * (`holdsPhiLadderRequiredRole`; such a grant counts for nothing, as `GET /api/site/grants/holders` marks it).
 */
export type AdminUserLadderLevel = { ladder: string; level: number };

export type ListAdminUsersOptions = {
  /** The ladders that count on the Site (`listPhiCountingLadders`): what `levels` and the ladder filter read. */
  ladders: ReadonlyMap<string, PhiCountingLadder>;
  /**
   * Matched on the e-mail address and the names; a search that is a customer number of this Site
   * (`findPhisCustomerNumberHolders`) matches its holder instead.
   */
  search?: string;
  accountType?: AdminUserAccountType | "all";
  enabled?: "all" | "enabled" | "disabled";
  /**
   * Only users who stand on this ladder: at least `minLevel` (default Member) or, with `duties`, holding one
   * of those duty bits (any one admits) -- from their own grant or a Team's (`phiLadderStandingRowsSql`), a
   * Manager holding every duty; and every enabled Site Admin, who holds every level and duty. The level is the
   * effective one, as `levels` and the viewer's `levelClaims` count it: each origin as the highest level the
   * ladder offers not above it, nothing for somebody who is not Staff or lacks a Core ladder's Area role. A ladder
   * not in `ladders` matches the Admins alone.
   */
  ladder?: { ladder: string; minLevel?: number; duties?: number };
  sortKey?: AdminUserSortKey | string;
  sortOrder?: AdminUserSortOrder | string;
  page?: number;
  pageSize?: number;
};

/** The account columns are the ones every account read selects, so they are its row type, not a copy. */
type ListAdminUsersQueryResult = UserAccountRow & {
  created_at: string;
  updated_at: string;
  first_name: string | null;
  last_name: string | null;
  company_name: string | null;
  core_role_flags: number;
  effective_core_role_flags: number;
  user_site_flags: number;
  last_login_at: string | null;
  display_name: string;
  customer_number: string | null;
  account_type: AdminUserAccountType;
  enabled: boolean;
  total_count: number;
  /** The highest stored level per ladder over every origin (empty for somebody without a Core role). */
  ladder_levels: { ladder: string; level: number }[];
};

type SiteUserCountQueryResult = {
  site_total: number;
};

function normalizeSearch(value?: string) {
  return value?.trim().toLowerCase() ?? "";
}

function normalizeSortOrder(value?: string): AdminUserSortOrder {
  return value?.trim().toLowerCase() === "descend" ? "descend" : "ascend";
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function buildOrderBy(sortKey: string | undefined, sortOrder: AdminUserSortOrder, alias: string) {
  const direction = sortOrder === "descend" ? "DESC" : "ASC";
  switch (sortKey) {
    case "email":
      return `${alias}.email_normalized ${direction}, ${alias}.id ${direction}`;
    case "accountType":
      return `${alias}.account_type ${direction}, ${alias}.id ${direction}`;
    case "enabled":
      return `${alias}.enabled ${direction}, ${alias}.id ${direction}`;
    case "createdAt":
      return `${alias}.created_at ${direction}, ${alias}.id ${direction}`;
    case "lastLoginAt":
      return `${alias}.last_login_at ${direction} NULLS LAST, ${alias}.id ${direction}`;
    case "name":
    default:
      return `${alias}.display_name ${direction}, ${alias}.id ${direction}`;
  }
}

/**
 * The lowest stored level that counts as at least `level` on a ladder offering `offered`: the lowest offered level
 * not below it, since a stored level counts as the highest offered level not above it. null where none does.
 */
function lowestStoredLevelCountingAs(level: number, offered: number): number | null {
  return phisOfferedLadderLevels(offered).find((candidate) => candidate >= level) ?? null;
}

/** Each counting ladder a person holds a level on, in the Site's ladder order, at the effective level. */
function projectAdminUserLadderLevels(
  stored: readonly { ladder: string; level: number }[],
  effectiveCoreRoleFlags: number,
  ladders: ReadonlyMap<string, PhiCountingLadder>,
): AdminUserLadderLevel[] {
  // Customers hold no level (`projectPhiViewerLevelClaims`).
  if (effectiveCoreRoleFlags === 0) return [];
  const byLadder = new Map(stored.map((entry) => [entry.ladder, entry.level]));
  const levels: AdminUserLadderLevel[] = [];
  for (const [key, ladder] of ladders) {
    const level = byLadder.get(key);
    if (level === undefined || !holdsPhiLadderRequiredRole(key, effectiveCoreRoleFlags)) continue;
    const effective = phiEffectiveOriginLevel(level, ladder);
    if (effective > 0) levels.push({ ladder: key, level: effective });
  }
  return levels;
}

export async function listAdminUsersForSite(siteId: number, options: ListAdminUsersOptions) {
  const pool = getPool();
  const params: unknown[] = [siteId];
  const conditions: string[] = [];

  const search = normalizeSearch(options.search);
  const numbered = search ? await findPhisCustomerNumberHolders(pool, siteId, search) : [];
  if (numbered.length > 0) {
    // A customer number names its holder: found by the stored number's index, never by a pattern.
    params.push(numbered);
    conditions.push(`ua.id = ANY($${params.length}::int[])`);
  } else if (search) {
    const searchParam = `%${escapeLike(search)}%`;
    params.push(searchParam);
    const index = params.length;
    conditions.push(
      `(
        lower(email.email_normalized) LIKE $${index} ESCAPE '\\'
        OR lower(COALESCE(up.first_name, '')) LIKE $${index} ESCAPE '\\'
        OR lower(COALESCE(up.last_name, '')) LIKE $${index} ESCAPE '\\'
        OR lower(COALESCE(up.company_name, '')) LIKE $${index} ESCAPE '\\'
        OR lower(COALESCE(CONCAT_WS(' ', up.first_name, up.last_name), '')) LIKE $${index} ESCAPE '\\'
        OR lower(COALESCE(up.display_name, '')) LIKE $${index} ESCAPE '\\'
      )`,
    );
  }

  const accountType = options.accountType?.trim().toLowerCase();
  if (accountType === "staff") {
    conditions.push(`usr.user_id IN (SELECT user_id FROM staff_candidates)`, `effective_roles.flags <> 0`);
  } else if (accountType === "customer") {
    conditions.push(`effective_roles.flags = 0`);
  }

  const enabled = options.enabled?.trim().toLowerCase();
  if (enabled === "enabled") {
    conditions.push(`COALESCE(usr.user_site_flags, 0) & $${params.length + 1} = 0`);
    params.push(USER_SITE_FLAG_DISABLED);
  } else if (enabled === "disabled") {
    conditions.push(`COALESCE(usr.user_site_flags, 0) & $${params.length + 1} <> 0`);
    params.push(USER_SITE_FLAG_DISABLED);
  }

  if (options.ladder) {
    const ladder = options.ladders.get(options.ladder.ladder);
    const minLevel = options.ladder.minLevel ?? 0;
    const duties = options.ladder.duties ?? 0;
    const adminCondition = `((effective_roles.flags & ${PhiBaseRole.Admin}) <> 0
        AND (usr.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0)`;
    if (!ladder) {
      conditions.push(adminCondition);
    } else {
      // Stored levels compared against the lowest one that counts as wanted: a level the ladder no longer offers
      // counts as the highest offered one below it (`phisEffectiveLadderLevel`), so it never counts as more.
      const levelThreshold = duties === 0 || minLevel > 0
        ? lowestStoredLevelCountingAs(Math.max(minLevel, PhiGroupMembershipFlags.Member), ladder.levels)
        : null;
      // A Manager holds every duty, where the ladder offers Manager.
      const managerThreshold = duties !== 0 ? lowestStoredLevelCountingAs(PhiGroupMembershipFlags.Manager, ladder.levels) : null;
      params.push(ladder.ladder, levelThreshold, managerThreshold, duties & ladder.dutyMask, readPhiLadderRequiredRoleFlags(ladder.ladder));
      const [ladderParam, levelParam, managerParam, dutiesParam, roleParam] = [4, 3, 2, 1, 0].map((back) => params.length - back);
      conditions.push(
        `((
          effective_roles.flags <> 0
          AND ($${roleParam}::int = 0 OR (effective_roles.flags & ($${roleParam}::int | ${PhiBaseRole.Admin})) <> 0)
          AND EXISTS (
            SELECT 1 FROM (${phiLadderStandingRowsSql("$1", "ua.id")}) standing
            WHERE standing.ladder_key = $${ladderParam}
              AND (
                standing.level >= $${levelParam}::int
                OR standing.level >= $${managerParam}::int
                OR (standing.duties & $${dutiesParam}::int) <> 0
              )
          )
        ) OR ${adminCondition})`,
      );
    }
  }

  const pageSize = Math.max(1, Math.min(200, Math.trunc(options.pageSize ?? 20) || 20));
  const page = Math.max(1, Math.trunc(options.page ?? 1) || 1);
  const offset = (page - 1) * pageSize;
  params.push(pageSize, offset);

  const sortOrder = normalizeSortOrder(options.sortOrder);

  const sql = `
    WITH staff_candidates AS MATERIALIZED (${phiSiteStaffCandidateIdsSql("$1")}),
    base AS (
      SELECT
        ua.id,
        email.email_normalized,
        credential.password_hash,
        ua.preferred_locale,
        ua.flags,
        ua.created_at,
        ua.updated_at,
        up.first_name,
        up.last_name,
        up.company_name,
        COALESCE(core_claim.role_flags, 0) AS core_role_flags,
        effective_roles.flags AS effective_core_role_flags,
        usr.user_site_flags,
        usr.last_login_at,
        COALESCE(${userDisplayNameSql("up")}, email.email_normalized) AS display_name,
        cn.number AS customer_number,
        CASE
          WHEN effective_roles.flags <> 0 THEN 'staff'
          ELSE 'customer'
        END AS account_type,
        usr.user_site_flags & ${USER_SITE_FLAG_DISABLED} = 0 AS enabled
      FROM phis.user_site_memberships usr
      JOIN phis.user_accounts ua
        ON ua.id = usr.user_id
      JOIN LATERAL (
        SELECT candidate.email_normalized
        FROM phis.user_emails candidate
        WHERE candidate.user_id = ua.id
        ORDER BY (candidate.flags & 1) DESC, candidate.verified_at DESC, candidate.id ASC
        LIMIT 1
      ) email ON TRUE
      LEFT JOIN phis.user_password_credentials credential
        ON credential.user_id = ua.id
      LEFT JOIN phis.user_profiles up
        ON up.user_id = ua.id
      LEFT JOIN phis.site_customer_numbers cn
        ON cn.site_id = $1
       AND cn.user_id = ua.id
      LEFT JOIN phis.user_site_role_claims core_claim
        ON core_claim.user_id = ua.id
       AND core_claim.site_id = $1
       AND core_claim.provider_id = '${PHI_CORE_ROLE_PROVIDER_ID}'
      CROSS JOIN LATERAL (
        SELECT CASE WHEN ua.id IN (SELECT user_id FROM staff_candidates)
                    THEN ${phiEffectiveCoreRoleFlagsSql("$1", "ua.id")} ELSE 0 END::int AS flags
      ) effective_roles
      WHERE usr.site_id = $1${conditions.length > 0 ? ` AND ${conditions.join(" AND ")}` : ""}
    ),
    paged AS (
      SELECT
        base.*,
        COUNT(*) OVER()::int AS total_count
      FROM base
      ORDER BY ${buildOrderBy(options.sortKey, sortOrder, "base")}
      LIMIT $${params.length - 1}
      OFFSET $${params.length}
    )
    SELECT paged.*, membership_sites.site_ids, ladder_levels.levels AS ladder_levels
    FROM paged
    CROSS JOIN LATERAL (
      SELECT ARRAY_AGG(membership.site_id ORDER BY membership.site_id)::int[] AS site_ids
      FROM phis.user_site_memberships membership
      WHERE membership.user_id = paged.id
    ) membership_sites
    -- Per ladder the highest stored level over every origin, for the page's rows only; nobody without a Core role
    -- holds a level, so customers are not read.
    CROSS JOIN LATERAL (
      SELECT COALESCE(json_agg(json_build_object('ladder', standing.ladder_key, 'level', standing.level)), '[]'::json) AS levels
      FROM (
        SELECT origin.ladder_key, MAX(origin.level)::int AS level
        FROM (${phiLadderStandingRowsSql("$1", "paged.id")}) origin
        WHERE paged.effective_core_role_flags <> 0
        GROUP BY origin.ladder_key
      ) standing
    ) ladder_levels
    ORDER BY ${buildOrderBy(options.sortKey, sortOrder, "paged")}
  `;

  const [{ rows }, siteTotalResult] = await Promise.all([
    pool.query<ListAdminUsersQueryResult>(sql, params),
    pool.query<SiteUserCountQueryResult>(
      `SELECT COUNT(*)::int AS site_total
       FROM phis.user_site_memberships
       WHERE site_id = $1`,
      [siteId],
    ),
  ]);
  const total = rows[0]?.total_count ?? 0;
  const siteTotal = siteTotalResult.rows[0]?.site_total ?? 0;

  return {
    rows: rows.map((row) => ({
      ...mapUserAccountRow(row),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      firstName: row.first_name,
      lastName: row.last_name,
      companyName: row.company_name,
      /** The person's own Core roles, which a save edits. */
      coreRoleFlags: row.core_role_flags,
      /** Their own and their Teams' (`phiEffectiveCoreRoleFlagsSql`): what they actually hold. */
      effectiveCoreRoleFlags: row.effective_core_role_flags,
      siteFlags: row.user_site_flags,
      lastLoginAt: row.last_login_at,
      displayName: row.display_name,
      /** Their customer number on the Site as given (`site_customer_numbers`); null where none was. */
      customerNumber: row.customer_number,
      accountType: row.account_type,
      enabled: row.enabled,
      /** Their effective level on each counting ladder (`AdminUserLadderLevel`), in the Site's ladder order. */
      levels: projectAdminUserLadderLevels(row.ladder_levels, row.effective_core_role_flags, options.ladders),
    })),
    total,
    siteTotal,
    page,
    pageSize,
  };
}

export async function setAdminUserEnabled(userId: number, siteId: number, enabled: boolean, db?: Pick<PoolClient, "query">) {
  const pool = db ?? getPool();
  const { rows } = await pool.query<{
    id: number;
    user_site_flags: number;
  }>(
    `UPDATE phis.user_site_memberships
     SET user_site_flags = CASE
           WHEN $3::boolean THEN (user_site_flags & ~($4::integer))
           ELSE (user_site_flags | $4::integer)
         END,
         updated_at = NOW()
     WHERE user_id = $1
       AND site_id = $2
     RETURNING id, user_site_flags`,
    [userId, siteId, enabled, USER_SITE_FLAG_DISABLED],
  );

  return rows[0]
    ? {
        id: rows[0].id,
        siteFlags: rows[0].user_site_flags,
        enabled: isUserSiteEnabled(rows[0].user_site_flags),
      }
    : null;
}

/**
 * People a group's Manager may name as a member.
 *
 * Deliberately narrow: Site members only, matched on name or address, capped, and answering with the
 * name and company rather than the address. A Manager needs to find a colleague, not to enumerate the
 * Site -- and the address they may have searched by is not handed back to them.
 */
/**
 * People who may be named as a member, for one group.
 *
 * The group is part of the question rather than a filter applied afterwards: whether someone is already
 * in it decides what naming them will do -- adding them, or changing the level they already hold. The
 * answer says so, so the interface can, instead of presenting both outcomes as the same choice.
 * Membership is read the same way the effective claims are, so an expired row does not count.
 */
/**
 * The digits a member search matches telephone numbers with, or null where the query is no telephone
 * number: only digits and what is written between them (spaces, `+`, `-`, `.`, `/`, parentheses), at
 * least three digits once the leading zeros are dropped. The zeros go because a number is written with a
 * trunk prefix (`079`) or an international one (`0041`, `+41`), and what is left is part of every
 * spelling of it; a query mixing letters and digits is a name.
 */
export function phisPhoneQueryDigits(query: string): string | null {
  if (!/^[0-9+\-./()\s]+$/u.test(query)) {
    return null;
  }
  const digits = query.replace(/\D/gu, "").replace(/^0+/u, "");
  return digits.length >= 3 ? digits : null;
}

/**
 * One page of the Site's members, for a picker that names a person by user id (`GET /api/site/members`):
 * matched on the name, any of the person's e-mail addresses or -- for a query that is a telephone number
 * (`phisPhoneQueryDigits`) -- the digits of their business telephone or mobile number; a query that is a
 * customer number of this Site (`findPhisCustomerNumberHolders`) matches its holder and nothing else. Ordered by name and
 * id, and answered with the id and the name only. The name is the one a person is shown under
 * (`userDisplayNameSql`) and, where they have none, `#<id>` -- never an address or a number, which the
 * staff this answers do not see in user administration either. Every membership counts, a disabled one
 * too: it is the membership a grant on the person's behalf asks for (`ensureMemberEntitlementSubject`).
 */
export async function searchSiteMembers(input: {
  siteId: number;
  query: string;
  page: number;
  pageSize: number;
  /**
   * Only staff: enabled members holding a Core role, their own or a Team's (Staff included) -- the people a
   * ladder's Manager hands levels to (`GET /api/site/grants/candidates`).
   */
  staffOnly?: boolean;
  /**
   * With `staffOnly`: only those whose effective Core roles hold one of these flags, or Admin -- the role a
   * Core ladder needs of its grantees (`PHI_CORE_LADDER_ROLES`, `holdsPhiLadderRequiredRole`). 0: any role.
   */
  roleFlags?: number;
}) {
  const query = input.query.trim();
  const holders = query ? await findPhisCustomerNumberHolders(getPool(), input.siteId, query) : [];
  const numbered = holders.length > 0 ? holders : null;
  const pattern = `%${query.replace(/[%_\\]/gu, (match) => `\\${match}`)}%`;
  const digits = numbered === null ? phisPhoneQueryDigits(query) : null;
  const roleFlags = input.roleFlags ? input.roleFlags | PhiBaseRole.Admin : 0;
  const { rows } = await getPool().query<{ id: number; display_name: string | null }>(
    `SELECT ua.id, ${userDisplayNameSql("up")} AS display_name
     FROM phis.user_site_memberships usm
     JOIN phis.user_accounts ua ON ua.id = usm.user_id
     LEFT JOIN phis.user_profiles up ON up.user_id = ua.id
     WHERE usm.site_id = $1
       AND (($9::int[] IS NOT NULL AND ua.id = ANY($9::int[])) OR ($9::int[] IS NULL AND ($2 = ''
         OR COALESCE(${userDisplayNameSql("up")}, '') ILIKE $3 ESCAPE '\\'
         OR EXISTS (
           SELECT 1 FROM phis.user_emails email
           WHERE email.user_id = ua.id AND email.email_normalized ILIKE $3 ESCAPE '\\'
         )
         OR ($6::text IS NOT NULL AND (up.phone_digits LIKE '%' || $6 || '%' OR up.mobile_digits LIKE '%' || $6 || '%')))))
       AND (NOT $7 OR (
         usm.user_id IN (${phiSiteStaffCandidateIdsSql("$1")})
         AND ${phiEffectiveCoreRoleFlagsSql("usm.site_id", "usm.user_id")} <> 0
         AND ($8::int = 0 OR (${phiEffectiveCoreRoleFlagsSql("usm.site_id", "usm.user_id")} & $8::int) <> 0)
         AND (usm.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0
       ))
     ORDER BY LOWER(COALESCE(${userDisplayNameSql("up")}, '')), ua.id
     LIMIT $4 OFFSET $5`,
    [input.siteId, query, pattern, input.pageSize, (input.page - 1) * input.pageSize, digits, input.staffOnly === true, roleFlags, numbered],
  );
  return rows.map((row) => ({ userId: row.id, displayName: row.display_name ?? `#${row.id}` }));
}

export async function searchSiteGroupMemberCandidates(input: {
  siteId: number;
  query: string;
  limit?: number;
  groupId?: number | null;
  /**
   * Whom the search answers (`siteGroupCandidateScope`): `all` the Site's members; `staff` its Staff accounts
   * (enabled, holding a Core role, their own or a Team's); `contacts` the people who share a group in service
   * with `actorUserId`, and the one member whose e-mail address is the query exactly. Default `all`.
   */
  scope?: "all" | "staff" | "contacts";
  actorUserId?: number | null;
  /** Left out of the answer (a Team's searcher: nobody adds themselves). */
  excludeUserId?: number | null;
}) {
  const query = input.query.trim();
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const pattern = `%${query.replace(/[%_\\]/gu, (match) => `\\${match}`)}%`;
  const scope = input.scope ?? "all";
  const { rows } = await getPool().query<{
    id: number; display_name: string | null; company_name: string | null; member: boolean;
  }>(
    `SELECT ua.id,
            COALESCE(${userDisplayNameSql("up")}, email.email_normalized)
              AS display_name,
            up.company_name,
            EXISTS (
              SELECT 1 FROM phis.site_group_members m
              WHERE m.site_id = usm.site_id AND m.user_id = ua.id AND m.group_id = $5
                -- In the group directly: naming somebody here writes their direct row.
                AND m.source_connection_key <> '${PHI_NESTED_CONNECTION_KEY}'
                AND (m.valid_until IS NULL OR m.valid_until > NOW())
            ) AS member
     FROM phis.user_site_memberships usm
     JOIN phis.user_accounts ua ON ua.id = usm.user_id
     LEFT JOIN phis.user_profiles up ON up.user_id = ua.id
     LEFT JOIN LATERAL (
       SELECT candidate.email_normalized
       FROM phis.user_emails candidate
       WHERE candidate.user_id = ua.id
       ORDER BY (candidate.flags & 1) DESC, candidate.verified_at DESC, candidate.id ASC
       LIMIT 1
     ) email ON TRUE
     WHERE usm.site_id = $1
       AND ($7::int IS NULL OR ua.id <> $7)
       AND ($6 <> 'staff' OR (
         usm.user_id IN (${phiSiteStaffCandidateIdsSql("$1")})
         AND ${phiEffectiveCoreRoleFlagsSql("usm.site_id", "usm.user_id")} <> 0
         AND (usm.user_site_flags & ${USER_SITE_FLAG_DISABLED}) = 0
       ))
       AND (
         ($6 <> 'contacts'
           AND ($2 = ''
             OR email.email_normalized ILIKE $3 ESCAPE '\\'
             OR COALESCE(${userDisplayNameSql("up")}, '') ILIKE $3 ESCAPE '\\'))
         OR ($6 = 'contacts' AND (
           -- The member whose address is the query, exactly: somebody the searcher already knows.
           ($2 <> '' AND EXISTS (
             SELECT 1 FROM phis.user_emails exact
             WHERE exact.user_id = ua.id AND exact.email_normalized = LOWER($2)
           ))
           -- People who share a group in service with the searcher, both directly: an edge grants reach,
           -- never acquaintance (owner, 2026-12-13).
           OR (EXISTS (
             SELECT 1
             FROM phis.site_group_members theirs
             JOIN phis.site_group_members mine
               ON mine.group_id = theirs.group_id AND mine.site_id = theirs.site_id AND mine.user_id = $8
             JOIN phis.site_groups shared ON shared.id = theirs.group_id AND shared.site_id = theirs.site_id
             WHERE theirs.site_id = usm.site_id AND theirs.user_id = ua.id
               AND shared.retired_at IS NULL
               AND theirs.source_connection_key <> '${PHI_NESTED_CONNECTION_KEY}'
               AND mine.source_connection_key <> '${PHI_NESTED_CONNECTION_KEY}'
               AND (theirs.valid_until IS NULL OR theirs.valid_until > NOW())
               AND (mine.valid_until IS NULL OR mine.valid_until > NOW())
           ) AND ($2 = ''
             OR email.email_normalized ILIKE $3 ESCAPE '\\'
             OR COALESCE(${userDisplayNameSql("up")}, '') ILIKE $3 ESCAPE '\\'))
         ))
       )
     ORDER BY LOWER(COALESCE(${userDisplayNameSql("up")}, email.email_normalized, '')),
              ua.id
     LIMIT $4`,
    [
      input.siteId, query, pattern, limit, input.groupId ?? 0, scope,
      input.excludeUserId ?? null, input.actorUserId ?? 0,
    ],
  );
  return rows.map((row) => ({
    userId: row.id,
    displayName: row.display_name ?? `#${row.id}`,
    companyName: row.company_name,
    member: row.member,
  }));
}
