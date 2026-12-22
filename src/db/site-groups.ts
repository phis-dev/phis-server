import "server-only";

import type { PoolClient } from "pg";

import type { PhiSiteGroupKindValue } from "@phis/contracts/site-groups";

import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import type { PhiGroupProviderId, PhiViewerGroupClaim } from "@/lib/authorization";
import { userDisplayNameSql } from "@/db/user-profiles";
import { bumpPhiAuthorizationRevision, listPhiTeamMemberUserIds } from "@/db/ladder-grants.mts";
import {
  PHI_NESTED_CONNECTION_KEY,
  lockPhiGroupNesting,
  recomputePhiNestedMemberships,
  refreshPhiNestingForGroups,
} from "@/db/site-group-nesting.mts";
import { getPool, withTransaction, withTransactionOn } from "@/lib/db";
import { schedulePhisGroupRuleAnnouncement } from "@/lib/addons/event-trigger";
import { readPhisInstalledProviders } from "@/lib/addons/group-rule-providers";
import {
  PHI_CORE_GROUP_PROVIDER_ID,
  PhiGroupMembershipFlags,
  PhiSiteGroupFlags,
  normalizePhiGroupMembershipFlags,
  normalizePhiSiteGroupFlags,
  phiSiteGroupInitialFlags,
} from "@/lib/constants/site-groups";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

type DbQueryable = Pick<PoolClient, "query">;

export type SiteGroupRecord = {
  id: number;
  siteId: number;
  providerId: PhiGroupProviderId;
  key: string;
  name: string;
  /** What the group is (`PhiSiteGroupKind`): Team 1, Company 2, Project 3. Fixed at creation. */
  kind: number;
  flags: number;
  /** When the group was retired, or `null` while it is in service. */
  retiredAt: string | null;
  authority: { providerId: PhiGroupProviderId; connectionKey: string | null };
  capabilities: readonly ("read" | "update" | "delete" | "addMembers" | "removeMembers")[];
};

function normalizeGroupKey(value: string) {
  const key = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,159}$/u.test(key)) throw new Error("Invalid Site group key.");
  return key;
}

type SiteGroupRow = {
  id: number; site_id: number; provider_id: string; key: string; name: string; kind: number; flags: number;
  retired_at: Date | string | null;
};

function mapGroup(row: SiteGroupRow): SiteGroupRecord {
  const providerId = row.provider_id as PhiGroupProviderId;
  const local = providerId === PHI_CORE_GROUP_PROVIDER_ID;
  return {
    id: row.id,
    siteId: row.site_id,
    providerId,
    key: row.key,
    name: row.name,
    kind: row.kind,
    flags: row.flags,
    retiredAt: row.retired_at == null ? null : new Date(row.retired_at).toISOString(),
    authority: { providerId, connectionKey: null },
    capabilities: local ? ["read", "update", "delete", "addMembers", "removeMembers"] : ["read"],
  };
}

/** One page of a list: one-based, as the list routes read it. */
export type SiteGroupListPage = { page: number; pageSize: number };

export type SiteGroupListFilter = {
  includeRetired?: boolean;
  /** Only the groups with these identities -- the claims of one actor, for "the groups I am in". */
  identities?: readonly { providerId: string; key: string }[];
  /** Only these groups, by id -- the ones an actor is in directly (`listDirectSiteGroupIdsForUser`). */
  groupIds?: readonly number[];
};

/*
 * The filter as SQL, shared by the list and its count so the two cannot answer different questions.
 * An identity is a pair, and a group is matched on both halves of it.
 */
function siteGroupListWhere(siteId: number, filter: SiteGroupListFilter | undefined) {
  const identities = filter?.identities;
  return {
    where: `g.site_id = $1 AND ($2 OR g.retired_at IS NULL)
       AND ($3::text[] IS NULL OR (g.provider_id, g.key) IN (SELECT * FROM unnest($3::text[], $4::text[])))
       AND ($5::int[] IS NULL OR g.id = ANY($5::int[]))`,
    params: [
      siteId,
      filter?.includeRetired === true,
      identities ? identities.map((identity) => identity.providerId) : null,
      identities ? identities.map((identity) => identity.key) : null,
      filter?.groupIds ? [...filter.groupIds] : null,
    ] as unknown[],
  };
}

/**
 * The Site's groups.
 *
 * Retired groups are left out unless asked for, because every ordinary caller wants the groups that
 * are in service. Administration asks for them: a retired group still holds its key, so the one place
 * that could be surprised by a name being taken is the one place that must be able to see why.
 *
 * A page is cut here, in SQL, rather than by the caller: a Site's groups are not bounded by anything.
 */
export async function listSiteGroups(
  siteId: number,
  options?: SiteGroupListFilter & { page?: SiteGroupListPage },
) {
  const { where, params } = siteGroupListWhere(siteId, options);
  const page = options?.page;
  if (page) params.push(page.pageSize, (page.page - 1) * page.pageSize);
  const { rows } = await getPool().query<SiteGroupRow & { member_count: number | string }>(
    `SELECT g.id, g.site_id, g.provider_id, g.key, g.name, g.kind, g.flags, g.retired_at,
            -- People, not rows: one person may hold several rows (a direct one, one per nested group).
            (SELECT COUNT(DISTINCT m.user_id) FROM phis.site_group_members m
              WHERE m.group_id = g.id AND m.site_id = g.site_id) AS member_count
     FROM phis.site_groups g
     WHERE ${where}
     ORDER BY g.retired_at IS NOT NULL, LOWER(g.name), g.id
     ${page ? "LIMIT $6 OFFSET $7" : ""}`,
    params,
  );
  return rows.map((row) => ({ ...mapGroup(row), memberCount: Number(row.member_count) }));
}

/** How many groups the same filter finds, for a list that shows one page of them. */
export async function countSiteGroups(siteId: number, filter?: SiteGroupListFilter) {
  const { where, params } = siteGroupListWhere(siteId, filter);
  const { rows } = await getPool().query<{ total: number | string }>(
    `SELECT COUNT(*) AS total FROM phis.site_groups g WHERE ${where}`,
    params,
  );
  return Number(rows[0]?.total ?? 0);
}

/**
 * The groups this actor belongs to, with the level they hold in each.
 *
 * Resolved from the same claim projection every authorization decision uses, so a group contributed by
 * a provider appears exactly as it would anywhere else -- including disappearing when that provider is
 * unavailable, which is the behaviour the rest of the system relies on.
 */
export async function listSiteGroupsForUser(siteId: number, userId: number) {
  const claims = await resolveEffectivePhiViewerGroupClaims(siteId, userId);
  if (claims.length === 0) return [];
  const byIdentity = new Map(claims.map((claim) => [`${claim.providerId}\u0000${claim.key}`, claim.flags]));
  const groups = await listSiteGroups(siteId, { identities: claims });
  return groups.flatMap((group) => {
    const membershipFlags = byIdentity.get(`${group.providerId}\u0000${group.key}`);
    return membershipFlags == null ? [] : [{ ...group, membershipFlags }];
  });
}

/** Whether this person manages a group in service of one of these kinds (a Project's creator, say). */
export async function managesSiteGroupOfKinds(siteId: number, userId: number, kinds: readonly number[]) {
  return (await listSiteGroupsForUser(siteId, userId)).some((group) =>
    kinds.includes(group.kind) &&
    (group.membershipFlags & PhiGroupMembershipFlags.Manager) === PhiGroupMembershipFlags.Manager);
}

export type SiteGroupMemberRecord = {
  userId: number;
  displayName: string;
  email: string | null;
  companyName: string | null;
  membershipFlags: number;
  sourceProviderId: string;
  sourceConnectionKey: string;
  validUntil: string | null;
  createdAt: string;
  /**
   * Where a row an edge implies (`sourceConnectionKey` `'nested'`) came from: the member group it was
   * derived through, the immediate one -- administration walks the edges to explain a longer path. Null for
   * a direct row.
   */
  via: { groupId: number; name: string } | null;
};

/**
 * Whether a membership row is direct -- written by somebody, not implied by an edge. The "who may see whom"
 * readers count only these on both sides: an edge grants reach, never acquaintance (owner, 2026-12-13).
 */
export function phiDirectGroupMemberSql(memberRef: string) {
  return `${memberRef}.source_connection_key <> '${PHI_NESTED_CONNECTION_KEY}'`;
}

/** The member group a `'nested'` row names in its binding (`group:<id>`), joined for its name. */
function viaJoinSql(memberRef: string) {
  return `LEFT JOIN phis.site_groups via
       ON ${memberRef}.source_connection_key = '${PHI_NESTED_CONNECTION_KEY}'
      AND via.site_id = ${memberRef}.site_id
      AND via.id = CASE WHEN ${memberRef}.source_binding_or_assertion_key ~ '^group:[0-9]+$'
                        THEN SUBSTRING(${memberRef}.source_binding_or_assertion_key FROM 7)::int END`;
}

/**
 * The members of one group, as administration needs to see them.
 *
 * Every source is listed, not just the local one: a member a Directory contributes is a member, and
 * hiding it would make the level someone actually has unexplainable. `sourceProviderId` is what says
 * which rows administration may edit -- a provider-owned row is read here and changed at its source.
 */
/**
 * What one member may see of another.
 *
 * Administration sees the row as it is. A member sees who is in their group and at which level, plus
 * the company when the group says so -- never an address: what a member needs is to recognize a
 * colleague, and a colleague is recognized by name. The projection happens here rather than in the
 * route so no caller can forget it.
 */
export function projectSiteGroupMemberForMember(
  member: SiteGroupMemberRecord,
  groupFlags: number,
): SiteGroupMemberRecord {
  return {
    ...member,
    email: null,
    companyName: (groupFlags & PhiSiteGroupFlags.ShowMemberCompany) !== 0 ? member.companyName : null,
  };
}

export async function listSiteGroupMembers(
  siteId: number,
  groupId: number,
  /**
   * `direct`: only rows somebody wrote, none an edge implies -- what a member sees of the others, and what
   * `groups:v1` `members` answers. Administration reads every row, with `via` saying where a derived one
   * came from.
   */
  options?: { page?: SiteGroupListPage; direct?: boolean },
) {
  const page = options?.page;
  const { rows } = await getPool().query<{
    user_id: number; display_name: string | null; email_normalized: string | null;
    company_name: string | null;
    membership_flags: number; source_provider_id: string; source_connection_key: string;
    valid_until: Date | string | null; created_at: Date | string;
    via_group_id: number | null; via_name: string | null;
  }>(
    `SELECT m.user_id,
            ${userDisplayNameSql("up")} AS display_name,
            email.email_normalized,
            up.company_name,
            m.membership_flags, m.source_provider_id, m.source_connection_key,
            m.valid_until, m.created_at,
            via.id AS via_group_id, via.name AS via_name
     FROM phis.site_group_members m
     ${viaJoinSql("m")}
     LEFT JOIN phis.user_profiles up ON up.user_id = m.user_id
     LEFT JOIN LATERAL (
       SELECT candidate.email_normalized
       FROM phis.user_emails candidate
       WHERE candidate.user_id = m.user_id
       ORDER BY (candidate.flags & 1) DESC, candidate.verified_at DESC, candidate.id ASC
       LIMIT 1
     ) email ON TRUE
     WHERE m.site_id = $1 AND m.group_id = $2
       ${options?.direct === true ? `AND ${phiDirectGroupMemberSql("m")}` : ""}
     ORDER BY m.membership_flags DESC,
              LOWER(COALESCE(${userDisplayNameSql("up")}, '')),
              m.user_id
     ${page ? "LIMIT $3 OFFSET $4" : ""}`,
    page ? [siteId, groupId, page.pageSize, (page.page - 1) * page.pageSize] : [siteId, groupId],
  );
  return rows.map((row): SiteGroupMemberRecord => ({
    userId: row.user_id,
    displayName: row.display_name ?? `#${row.user_id}`,
    email: row.email_normalized,
    companyName: row.company_name,
    membershipFlags: row.membership_flags,
    sourceProviderId: row.source_provider_id,
    sourceConnectionKey: row.source_connection_key,
    validUntil: row.valid_until == null ? null : new Date(row.valid_until).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
    via: row.via_group_id == null ? null : { groupId: row.via_group_id, name: row.via_name ?? `#${row.via_group_id}` },
  }));
}

/**
 * The first of `groupIds`, in the order given, that `userId` is a member of, with the member row.
 *
 * `groups.user` used to list every member of every one of the actor's groups until the person turned
 * up: one query per group, each carrying the whole group. This is one query that walks the groups in
 * the actor's order and stops at the first that holds the person -- the order matters, because the
 * first shared group settles what the Add-on may see of them.
 */
export async function findFirstSharedSiteGroupMember(
  siteId: number,
  groupIds: readonly number[],
  userId: number,
): Promise<{ groupId: number; member: SiteGroupMemberRecord } | null> {
  if (groupIds.length === 0) {
    return null;
  }
  const { rows } = await getPool().query<{
    group_id: number;
    user_id: number; display_name: string | null; email_normalized: string | null;
    company_name: string | null;
    membership_flags: number; source_provider_id: string; source_connection_key: string;
    valid_until: Date | string | null; created_at: Date | string;
  }>(
    `SELECT m.group_id,
            m.user_id,
            ${userDisplayNameSql("up")} AS display_name,
            email.email_normalized,
            up.company_name,
            m.membership_flags, m.source_provider_id, m.source_connection_key,
            m.valid_until, m.created_at
     FROM UNNEST($2::int[]) WITH ORDINALITY AS wanted(group_id, position)
     JOIN phis.site_group_members m
       ON m.site_id = $1 AND m.group_id = wanted.group_id AND m.user_id = $3
      -- A colleague is somebody in the group directly; an edge grants reach, not acquaintance.
      AND ${phiDirectGroupMemberSql("m")}
     LEFT JOIN phis.user_profiles up ON up.user_id = m.user_id
     LEFT JOIN LATERAL (
       SELECT candidate.email_normalized
       FROM phis.user_emails candidate
       WHERE candidate.user_id = m.user_id
       ORDER BY (candidate.flags & 1) DESC, candidate.verified_at DESC, candidate.id ASC
       LIMIT 1
     ) email ON TRUE
     ORDER BY wanted.position
     LIMIT 1`,
    [siteId, [...groupIds], userId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  return {
    groupId: row.group_id,
    member: {
      userId: row.user_id,
      displayName: row.display_name ?? `#${row.user_id}`,
      email: row.email_normalized,
      companyName: row.company_name,
      membershipFlags: row.membership_flags,
      sourceProviderId: row.source_provider_id,
      sourceConnectionKey: row.source_connection_key,
      validUntil: row.valid_until == null ? null : new Date(row.valid_until).toISOString(),
      createdAt: new Date(row.created_at).toISOString(),
      via: null,
    },
  };
}

/** How many membership rows the same list has (`direct` as there), for a list that shows one page of them. */
export async function countSiteGroupMembers(siteId: number, groupId: number, options?: { direct?: boolean }) {
  const { rows } = await getPool().query<{ total: number | string }>(
    `SELECT COUNT(*) AS total FROM phis.site_group_members m WHERE m.site_id = $1 AND m.group_id = $2
       ${options?.direct === true ? `AND ${phiDirectGroupMemberSql("m")}` : ""}`,
    [siteId, groupId],
  );
  return Number(rows[0]?.total ?? 0);
}

/**
 * The groups in service in which this person holds a valid direct row -- the groups they are *in*, as
 * colleagues count it, as opposed to every group whose claim they hold (`listSiteGroupsForUser`), which an
 * edge also gives.
 */
export async function listDirectSiteGroupIdsForUser(siteId: number, userId: number): Promise<ReadonlySet<number>> {
  const { rows } = await getPool().query<{ group_id: number }>(
    `SELECT DISTINCT m.group_id
     FROM phis.site_group_members m
     JOIN phis.site_groups g ON g.id = m.group_id AND g.site_id = m.site_id
     WHERE m.site_id = $1 AND m.user_id = $2 AND ${phiDirectGroupMemberSql("m")}
       AND g.retired_at IS NULL
       AND (m.valid_until IS NULL OR m.valid_until > NOW())`,
    [siteId, userId],
  );
  return new Set(rows.map((row) => row.group_id));
}

/**
 * Creates one of Core's own groups. `kind` is the caller's to have checked (`readPhiSiteGroupKind`) and who
 * may create which kind is the route's question; it is never changed afterwards.
 */
export async function createLocalSiteGroup(
  input: { siteId: number; key: string; name: string; kind: PhiSiteGroupKindValue },
  db?: DbQueryable,
) {
  const key = normalizeGroupKey(input.key);
  const name = input.name.trim();
  if (!name) throw new Error("Site group name is required.");
  const { rows } = await (db ?? getPool()).query<SiteGroupRow>(
    `INSERT INTO phis.site_groups (site_id, provider_id, key, name, kind, flags)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, site_id, provider_id, key, name, kind, flags, retired_at`,
    [input.siteId, PHI_CORE_GROUP_PROVIDER_ID, key, name, input.kind, phiSiteGroupInitialFlags(input.kind)],
  );
  return mapGroup(rows[0]!);
}

export type PhiEffectiveGroupMemberRow = {
  group_id: number;
  group_provider_id: string;
  group_key: string;
  source_provider_id: string;
  membership_flags: number;
};

/**
 * The membership rows that grant anything, for one Site and user given as SQL expressions.
 *
 * Every authorization decision reads this one projection -- here, and inside the request-actor read
 * (`site-request-actor.ts`), which embeds it -- so the rules below hold everywhere at once.
 */
export function phiEffectiveGroupMemberRowsSql(siteRef: string, userRef: string) {
  return `SELECT g.id AS group_id, g.provider_id AS group_provider_id, g.key AS group_key,
            m.source_provider_id, m.membership_flags
     FROM phis.site_group_members m
     JOIN phis.site_groups g ON g.id = m.group_id AND g.site_id = m.site_id
     WHERE m.site_id = ${siteRef} AND m.user_id = ${userRef}
       -- A retired group grants nothing.
       AND g.retired_at IS NULL
       AND (m.valid_until IS NULL OR m.valid_until > NOW())`;
}

export async function readEffectiveGroupFlagsWithDb(
  db: DbQueryable,
  siteId: number,
  userId: number,
  availableProviderIds?: ReadonlySet<string>,
) {
  const { rows } = await db.query<PhiEffectiveGroupMemberRow>(phiEffectiveGroupMemberRowsSql("$1", "$2"), [siteId, userId]);
  return projectPhiEffectiveGroupClaims(rows, availableProviderIds ?? await readAvailablePhisProviderIds(siteId, db));
}

/** The group claims those rows grant, from providers that are available on the Site. */
export function projectPhiEffectiveGroupClaims(
  rows: readonly PhiEffectiveGroupMemberRow[],
  availableProviderIds: ReadonlySet<string>,
) {
  const availableProviders = new Set(availableProviderIds);
  availableProviders.add(PHI_CORE_GROUP_PROVIDER_ID);
  const claims = new Map<string, PhiViewerGroupClaim>();
  for (const row of rows) {
    if (!availableProviders.has(row.source_provider_id) || !availableProviders.has(row.group_provider_id)) continue;
    const id = `${row.group_provider_id}\0${row.group_key}`;
    const current = claims.get(id);
    claims.set(id, {
      providerId: row.group_provider_id as PhiGroupProviderId,
      key: row.group_key,
      flags: (current?.flags ?? 0) | row.membership_flags,
    });
  }
  return [...claims.values()].sort((left, right) =>
    left.providerId.localeCompare(right.providerId) || left.key.localeCompare(right.key),
  );
}

export async function resolveEffectivePhiViewerGroupClaims(
  siteId: number,
  userId: number,
  availableProviderIds?: ReadonlySet<string>,
  db?: Pick<PoolClient, "query">,
) {
  return readEffectiveGroupFlagsWithDb(db ?? getPool(), siteId, userId, availableProviderIds);
}

export async function getSiteGroupById(siteId: number, groupId: number, db?: Pick<PoolClient, "query">) {
  const { rows } = await (db ?? getPool()).query<SiteGroupRow>(
    `SELECT id, site_id, provider_id, key, name, kind, flags, retired_at FROM phis.site_groups
     WHERE site_id = $1 AND id = $2`,
    [siteId, groupId],
  );
  return rows[0] ? mapGroup(rows[0]) : null;
}

/**
 * The actor's effective membership level in one group.
 *
 * Resolved through the same claim projection every other authorization decision uses, rather than by
 * reading `site_group_members` directly: the union across sources, the provider-availability filter,
 * and the expiry rule all have to apply here too, and a second query would drift from them.
 */
export async function readEffectiveGroupMembershipFlags(
  siteId: number,
  groupId: number,
  userId: number,
  /**
   * This user's group claims where the caller already holds them -- a guard read them for its actor as
   * part of the authorization -- so the same projection is not read a second time in the request.
   */
  knownClaims?: readonly PhiViewerGroupClaim[],
  /** The client of a transaction the caller holds; asking the pool for a second one could starve it. */
  db?: Pick<PoolClient, "query">,
) {
  const group = await getSiteGroupById(siteId, groupId, db);
  if (!group) return 0;
  const claims = knownClaims ?? await resolveEffectivePhiViewerGroupClaims(siteId, userId, undefined, db);
  return claims.find((claim) => claim.providerId === group.providerId && claim.key === group.key)?.flags ?? 0;
}

/**
 * Writes a group's display flags.
 *
 * Only bits this build knows survive normalization, so an unknown bit set by a newer build is dropped
 * rather than carried into a decision nothing here understands.
 */
export async function setSiteGroupFlags(siteId: number, groupId: number, flags: number) {
  const { rows } = await getPool().query<SiteGroupRow>(
    `UPDATE phis.site_groups SET flags = $3 | CASE WHEN kind = ${PhiSiteGroupKind.Project} THEN 0 ELSE ${PhiSiteGroupFlags.ShowMemberCompany} END,
            updated_at = NOW()
     WHERE site_id = $1 AND id = $2 AND retired_at IS NULL
     RETURNING id, site_id, provider_id, key, name, kind, flags, retired_at`,
    [siteId, groupId, normalizePhiSiteGroupFlags(flags)],
  );
  return rows[0] ? mapGroup(rows[0]) : null;
}

/**
 * Renames one of Core's own groups. Its key stays: policies, Spaces and seeds find the group by it, and the
 * name is only what people read. A group of a provider or an Add-on is renamed at its source (null).
 */
export async function renameLocalSiteGroup(siteId: number, groupId: number, name: string) {
  const { rows } = await getPool().query<SiteGroupRow>(
    `UPDATE phis.site_groups SET name = $3, updated_at = NOW()
     WHERE site_id = $1 AND id = $2 AND provider_id = $4
     RETURNING id, site_id, provider_id, key, name, kind, flags, retired_at`,
    [siteId, groupId, name, PHI_CORE_GROUP_PROVIDER_ID],
  );
  return rows[0] ? mapGroup(rows[0]) : null;
}

/** A membership write the rows refuse, as opposed to one that failed: the routes answer it with a 409. */
export class SiteGroupMembershipRefusedError extends Error {}

/**
 * What a membership write answers with: the person's effective level in the one group that was written.
 *
 * Deliberately not the person's whole claim list. The caller may be that group's Manager, and a Manager
 * of one group has no business learning which other groups, at which levels, the person belongs to.
 */
export type SiteGroupMembershipWriteResult = {
  groupId: number;
  userId: number;
  membershipFlags: number;
};

async function readWrittenGroupMembership(
  client: DbQueryable,
  claims: readonly PhiViewerGroupClaim[],
  input: { siteId: number; groupId: number; userId: number },
): Promise<SiteGroupMembershipWriteResult> {
  const { rows } = await client.query<{ provider_id: string; key: string }>(
    "SELECT provider_id, key FROM phis.site_groups WHERE site_id = $1 AND id = $2",
    [input.siteId, input.groupId],
  );
  const group = rows[0];
  const claim = group
    ? claims.find((entry) => entry.providerId === group.provider_id && entry.key === group.key)
    : undefined;
  return { groupId: input.groupId, userId: input.userId, membershipFlags: claim?.flags ?? 0 };
}

/**
 * Writes a membership into a group whose provider is the caller's.
 *
 * The provider is a parameter rather than a constant because an Add-on's group is a group like any
 * other -- same table, same ladder, same projection -- and the only thing that differs is who owns it.
 * It is compared as well as inserted, so a caller can only reach the groups it brought: passing an
 * Add-on's id here cannot touch a Core group, and passing Core's cannot touch an Add-on's.
 */
export async function setLocalSiteGroupMembership(input: {
  siteId: number;
  groupId: number;
  userId: number;
  membershipFlags: number;
  /** Defaults to Core's own groups, which is every caller but the Add-on capability. */
  providerId?: string;
}, db?: PoolClient): Promise<SiteGroupMembershipWriteResult> {
  const flags = normalizePhiGroupMembershipFlags(input.membershipFlags);
  // Inside the caller's transaction where one is given (an accepted invitation joins with its claim).
  const written = await withTransactionOn(db, async (client) => {
    // Shared: an edge write takes it exclusively, so the recompute below sees one graph.
    await lockPhiGroupNesting(client, input.siteId, "shared");
    const before = await readEffectiveGroupFlagsWithDb(client, input.siteId, input.userId);
    const bindingKey = `local:${input.groupId}:${input.userId}`;
    const result = await client.query(
      `INSERT INTO phis.site_group_members (
         group_id, user_id, site_id, source_provider_id, source_connection_key,
         source_binding_or_assertion_key, membership_flags
       )
       -- The provider id is both inserted and compared, so it needs a stated type: without the cast
       -- PostgreSQL deduces text from one use and varchar from the other and rejects the statement.
       SELECT g.id, m.user_id, g.site_id, $4::varchar, 'local', $5, $6
       FROM phis.site_groups g
       JOIN phis.user_site_memberships m ON m.site_id = g.site_id AND m.user_id = $3
       WHERE g.id = $2 AND g.site_id = $1 AND g.provider_id = $4 AND g.retired_at IS NULL
       ON CONFLICT (group_id, user_id, source_provider_id, source_connection_key, source_binding_or_assertion_key)
       DO UPDATE SET membership_flags = EXCLUDED.membership_flags, updated_at = NOW()
       RETURNING group_id`,
      [
        input.siteId, input.groupId, input.userId,
        input.providerId ?? PHI_CORE_GROUP_PROVIDER_ID, bindingKey, flags,
      ],
    );
    if (result.rowCount !== 1) {
      throw new SiteGroupMembershipRefusedError(
        "Local group not found, retired, or the person is not a member of this Site.",
      );
    }
    // What the person's groups relay through edges follows; the claim comparison below bumps for both.
    await recomputePhiNestedMemberships(client, input.siteId, [input.userId], { bump: false, providers: readPhisInstalledProviders });
    const after = await readEffectiveGroupFlagsWithDb(client, input.siteId, input.userId);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      // A Team's Core roles come and go with its membership, and a factor policy scoped to them may reach
      // the person's sessions now: those look at it again too.
      await bumpPhiAuthorizationRevision(client, { siteId: input.siteId, userIds: [input.userId], sessions: true });
    }
    return readWrittenGroupMembership(client, after, input);
  });
  // What group rules gave follows in the transaction; their events after its commit, which is the caller's
  // where it passed its own transaction (and announces then).
  if (!db) schedulePhisGroupRuleAnnouncement(input.siteId);
  return written;
}

export async function removeLocalSiteGroupMembership(input: {
  siteId: number;
  groupId: number;
  userId: number;
  providerId?: string;
}): Promise<SiteGroupMembershipWriteResult> {
  const written = await withTransaction(async (client) => {
    await lockPhiGroupNesting(client, input.siteId, "shared");
    const before = await readEffectiveGroupFlagsWithDb(client, input.siteId, input.userId);
    await client.query(
      `DELETE FROM phis.site_group_members m USING phis.site_groups g
       WHERE m.group_id = g.id AND g.site_id = $1 AND g.id = $2 AND m.user_id = $3
         -- What a local write wrote, and nothing a Directory or another connection asserts.
         AND m.source_provider_id = $4 AND m.source_connection_key = 'local'`,
      [
        input.siteId, input.groupId, input.userId,
        input.providerId ?? PHI_CORE_GROUP_PROVIDER_ID,
      ],
    );
    // Rows the person holds in this group through an edge stay: they follow the member group, not this write.
    await recomputePhiNestedMemberships(client, input.siteId, [input.userId], { bump: false, providers: readPhisInstalledProviders });
    const after = await readEffectiveGroupFlagsWithDb(client, input.siteId, input.userId);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      // A Team's Core roles come and go with its membership, and a factor policy scoped to them may reach
      // the person's sessions now: those look at it again too.
      await bumpPhiAuthorizationRevision(client, { siteId: input.siteId, userIds: [input.userId], sessions: true });
    }
    return readWrittenGroupMembership(client, after, input);
  });
  schedulePhisGroupRuleAnnouncement(input.siteId);
  return written;
}

/**
 * Retires a group, or puts it back in service.
 *
 * Retiring is not deleting: the row stays and keeps its `(site_id, provider_id, key)`. Access policies
 * are serialized against that provider-qualified key, so releasing it would let a new group of the same
 * name inherit every policy the old one had, silently. See GROUPS_AND_STORAGE.md, "Retiring a group".
 *
 * Only a locally owned group has a state to write. A group a Directory contributes stops being asserted
 * at its source; retiring it here would state something the source disagrees with at the next sync.
 *
 * Every member's `authorization_revision` moves, in one statement rather than a per-user comparison:
 * the group's claim identity comes from this row alone, so a state change alters the effective claims
 * of every member of it without exception. Membership rows that are already expired are left out --
 * they contribute nothing either way.
 */
export async function setSiteGroupRetirement(input: {
  siteId: number;
  groupId: number;
  retired: boolean;
}) {
  const changed = await withTransaction(async (client) => {
    await lockPhiGroupNesting(client, input.siteId, "shared");
    const { rows } = await client.query<SiteGroupRow>(
      `UPDATE phis.site_groups
       SET retired_at = CASE WHEN $3 THEN NOW() ELSE NULL END, updated_at = NOW()
       WHERE site_id = $1 AND id = $2 AND provider_id = $4
         AND (retired_at IS NOT NULL) IS DISTINCT FROM $3
       RETURNING id, site_id, provider_id, key, name, kind, flags, retired_at`,
      [input.siteId, input.groupId, input.retired, PHI_CORE_GROUP_PROVIDER_ID],
    );
    if (rows.length === 0) {
      return null;
    }
    // A retired Team carries nothing from this moment, its Core roles included (sessions look again).
    await bumpPhiAuthorizationRevision(client, {
      siteId: input.siteId,
      userIds: await listPhiTeamMemberUserIds(client, input.siteId, input.groupId),
      sessions: true,
    });
    /*
     * A retired group relays nothing and takes nothing relayed, and one put back in service does both again:
     * the derived rows of everybody it reaches are rewritten, and whoever's changed is bumped.
     */
    await refreshPhiNestingForGroups(client, input.siteId, [input.groupId], { providers: readPhisInstalledProviders });
    return mapGroup(rows[0]!);
  });
  if (changed) schedulePhisGroupRuleAnnouncement(input.siteId);
  return changed;
}
