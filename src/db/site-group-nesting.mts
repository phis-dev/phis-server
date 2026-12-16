import type { Pool, PoolClient } from "pg";

import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import { withPoolTransaction } from "../lib/db-transaction.ts";
import { syncPhisGroupRuleEntitlements, type PhisInstalledProviders } from "./entitlement-group-rule-sync.mts";
import { bumpPhiAuthorizationRevision } from "./ladder-grants.mts";
import { lockPhiGroupNesting } from "./site-group-nesting-lock.mts";

export { lockPhiGroupNesting };

/**
 * Nested groups: "B is a member of A", and what Core writes because of it (GROUPS_AND_STORAGE.md,
 * "Nested groups"; owner, 2026-12-13).
 *
 * An edge in `site_group_edges` says every member of B holds the edge's level in A. Effective membership
 * stays flat and materialized: the rows an edge implies are written into `site_group_members` as rows of
 * their own -- `source_connection_key` `'nested'`, binding `group:<B>` -- on the write path, whenever a
 * membership, an edge or a retirement changes. Every reader of memberships therefore reads rows as it always
 * did, and nothing on the read path recurses.
 *
 * Three rules keep the graph something a write can reason about, all checked under one advisory lock per
 * Site: no cycle, at most `PHI_GROUP_NESTING_MAX_DEPTH` edges on any chain, at most
 * `PHI_GROUP_NESTING_MAX_PARENTS` groups a group is a member of and `PHI_GROUP_NESTING_MAX_MEMBER_GROUPS`
 * member groups a group has. An edge write takes the lock exclusively; every membership and retirement write
 * takes it shared, so a recompute always sees one stable graph.
 *
 * Plain `.mts` with the queryable passed in, as `ladder-grants.mts` is, because the CLI retires and restores
 * an Add-on's groups (`phis addon site`, `phis addon reconcile`) and has to recompute as the Server does.
 */

type Queryable = Pick<Pool | PoolClient, "query">;

/** The connection key Core reserves for the rows an edge implies. Local writes use `'local'`. */
export const PHI_NESTED_CONNECTION_KEY = "nested";

/** The longest chain of edges through any group. */
export const PHI_GROUP_NESTING_MAX_DEPTH = 3;
/** How many groups one group may be a member of. */
export const PHI_GROUP_NESTING_MAX_PARENTS = 8;
/** How many member groups one group may have: one per customer firm. */
export const PHI_GROUP_NESTING_MAX_MEMBER_GROUPS = 10_000;

/** The levels an edge carries: Member, Author, Editor -- never Manager. */
export const PHI_GROUP_EDGE_FLAGS = [1, 3, 7] as const;

export type PhiGroupEdgeFlags = (typeof PHI_GROUP_EDGE_FLAGS)[number];

export function readPhiGroupEdgeFlags(value: unknown): PhiGroupEdgeFlags | null {
  return (PHI_GROUP_EDGE_FLAGS as readonly unknown[]).includes(value) ? value as PhiGroupEdgeFlags : null;
}

export type PhiGroupNestingRefusal = "nesting_cycle" | "nesting_too_deep" | "nesting_fan_out" | "nesting_refused";

/** An edge the graph's rules refuse; the routes answer it with a 409 under `code`. */
export class PhiGroupNestingError extends Error {
  // A field of its own rather than a parameter property: the CLI loads this file with type stripping only.
  readonly code: PhiGroupNestingRefusal;

  constructor(code: PhiGroupNestingRefusal, message: string) {
    super(message);
    this.code = code;
  }
}

export type PhiGroupEdgeRecord = {
  id: number;
  groupId: number;
  memberGroupId: number;
  providerId: string;
  membershipFlags: PhiGroupEdgeFlags;
  createdByUserId: number | null;
  createdAt: string;
  updatedAt: string;
};

type EdgeRow = {
  id: number; group_id: number; member_group_id: number; provider_id: string; membership_flags: number;
  created_by_user_id: number | null; created_at: Date | string; updated_at: Date | string;
};

const EDGE_COLUMNS = "id, group_id, member_group_id, provider_id, membership_flags, created_by_user_id, created_at, updated_at";

function mapEdge(row: EdgeRow): PhiGroupEdgeRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    memberGroupId: row.member_group_id,
    providerId: row.provider_id,
    membershipFlags: row.membership_flags as PhiGroupEdgeFlags,
    createdByUserId: row.created_by_user_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * `body` in a transaction: one of its own where `db` is a pool, the caller's where it is a client. The
 * advisory lock and the row locks below only mean something inside one.
 */
export async function withPhiNestingTransaction<T>(db: Queryable, body: (client: Queryable) => Promise<T>): Promise<T> {
  const pool = db as Partial<Pick<Pool, "connect">>;
  return typeof pool.connect === "function"
    ? withPoolTransaction(db as Pool, body)
    : body(db);
}


/**
 * Everybody whose derived rows a change to these groups can move: the members of the groups and of every
 * group below them (their member groups, recursively, retired ones included -- a group put back in service
 * relays its members again), and whoever holds a row derived from one of them.
 */
export async function listPhiNestingReachUserIds(db: Queryable, siteId: number, groupIds: readonly number[]) {
  if (groupIds.length === 0) return [];
  const { rows } = await db.query<{ user_id: number }>(
    `WITH RECURSIVE below(group_id, depth) AS (
       SELECT UNNEST($2::int[]), 0
       UNION
       SELECT edge.member_group_id, below.depth + 1
       FROM below
       JOIN phis.site_group_edges edge ON edge.site_id = $1 AND edge.group_id = below.group_id
       WHERE below.depth < $3
     )
     SELECT DISTINCT member.user_id
     FROM phis.site_group_members member
     WHERE member.site_id = $1
       AND (member.group_id IN (SELECT group_id FROM below)
         OR (member.source_connection_key = $4
           AND member.source_binding_or_assertion_key = ANY(SELECT 'group:' || group_id FROM below)))
     ORDER BY member.user_id`,
    [siteId, [...groupIds], PHI_GROUP_NESTING_MAX_DEPTH, PHI_NESTED_CONNECTION_KEY],
  );
  return rows.map((row) => row.user_id);
}

/**
 * Rewrites the derived rows of these people on one Site to what the edges imply now, and answers whose
 * rows changed. On the write path only, inside the caller's transaction and under the nesting lock.
 *
 * One set-based statement for everybody: it starts at each person's valid direct rows in groups in service,
 * walks the edges upward through groups in service up to the depth limit, and diffs the result against the
 * person's `'nested'` rows. A derived row in A through B carries:
 *
 * - the edge's level, never the person's level in B;
 * - the provider of the row it was derived from: for a direct row that is B's own provider (a membership is
 *   written by its group's provider), and further up a chain the provider the membership started at -- so an
 *   Add-on that goes away takes every row its groups relayed with it, however far up a Core group sits;
 * - the latest `valid_until` of those rows, NULL where any is NULL, so expiry needs no recompute.
 *
 * The people's Site memberships are locked first, in id order, so two writes for one person serialize and
 * the revision bump follows the write that made the change. `bump` moves the authorization revision of
 * everybody whose rows changed (default); a caller that compares claims itself and bumps with `sessions`
 * passes false. The entries group rules give these people follow last (`syncPhisGroupRuleEntitlements`, which
 * reads the installed `providers` where the Site has rules).
 */
export async function recomputePhiNestedMemberships(
  db: Queryable,
  siteId: number,
  userIds: readonly number[],
  options: { bump?: boolean; providers: PhisInstalledProviders },
): Promise<number[]> {
  if (userIds.length === 0) return [];
  const ids = [...new Set(userIds)].sort((left, right) => left - right);
  await db.query(
    `SELECT user_id FROM phis.user_site_memberships
     WHERE site_id = $1 AND user_id = ANY($2::int[])
     ORDER BY user_id
     FOR UPDATE`,
    [siteId, ids],
  );
  const { rows } = await db.query<{ user_id: number }>(
    `WITH RECURSIVE origin AS MATERIALIZED (
       -- Materialized: the walk starts at these few rows. Inlined, the planner (on a Site whose edges were just bulk-loaded
       -- and not yet analyzed, one row estimated) starts at the Site's edges and loops over all of them: tens of seconds.
       SELECT member.user_id, member.group_id, member.source_provider_id, member.valid_until
       FROM phis.site_group_members member
       JOIN phis.site_groups grp ON grp.id = member.group_id AND grp.site_id = member.site_id
       WHERE member.site_id = $1 AND member.user_id = ANY($2::int[])
         AND member.source_connection_key <> $3
         AND grp.retired_at IS NULL
         AND (member.valid_until IS NULL OR member.valid_until > NOW())
     ),
     walk(user_id, group_id, via_group_id, source_provider_id, valid_until, membership_flags, depth) AS (
       SELECT origin.user_id, edge.group_id, edge.member_group_id, origin.source_provider_id, origin.valid_until,
              edge.membership_flags, 1
       FROM origin
       JOIN phis.site_group_edges edge ON edge.site_id = $1 AND edge.member_group_id = origin.group_id
       JOIN phis.site_groups target ON target.id = edge.group_id AND target.site_id = edge.site_id
       WHERE target.retired_at IS NULL
       UNION ALL
       SELECT walk.user_id, edge.group_id, edge.member_group_id, walk.source_provider_id, walk.valid_until,
              edge.membership_flags, walk.depth + 1
       FROM walk
       JOIN phis.site_group_edges edge ON edge.site_id = $1 AND edge.member_group_id = walk.group_id
       JOIN phis.site_groups target ON target.id = edge.group_id AND target.site_id = edge.site_id
       WHERE target.retired_at IS NULL AND walk.depth < $4
     ),
     desired AS (
       SELECT user_id, group_id, source_provider_id, 'group:' || via_group_id AS binding,
              MAX(membership_flags)::smallint AS membership_flags,
              CASE WHEN BOOL_OR(valid_until IS NULL) THEN NULL ELSE MAX(valid_until) END AS valid_until
       FROM walk
       GROUP BY user_id, group_id, source_provider_id, via_group_id
     ),
     removed AS (
       DELETE FROM phis.site_group_members member
       WHERE member.site_id = $1 AND member.user_id = ANY($2::int[]) AND member.source_connection_key = $3
         AND NOT EXISTS (
           SELECT 1 FROM desired
           WHERE desired.user_id = member.user_id AND desired.group_id = member.group_id
             AND desired.source_provider_id = member.source_provider_id
             AND desired.binding = member.source_binding_or_assertion_key
         )
       RETURNING member.user_id
     ),
     written AS (
       INSERT INTO phis.site_group_members AS member (
         group_id, user_id, site_id, source_provider_id, source_connection_key,
         source_binding_or_assertion_key, membership_flags, valid_until
       )
       SELECT desired.group_id, desired.user_id, $1, desired.source_provider_id, $3,
              desired.binding, desired.membership_flags, desired.valid_until
       FROM desired
       ON CONFLICT (group_id, user_id, source_provider_id, source_connection_key, source_binding_or_assertion_key)
       DO UPDATE SET membership_flags = EXCLUDED.membership_flags, valid_until = EXCLUDED.valid_until, updated_at = NOW()
         WHERE (member.membership_flags, member.valid_until) IS DISTINCT FROM (EXCLUDED.membership_flags, EXCLUDED.valid_until)
       RETURNING member.user_id
     )
     SELECT user_id FROM removed
     UNION
     SELECT user_id FROM written`,
    [siteId, ids, PHI_NESTED_CONNECTION_KEY, PHI_GROUP_NESTING_MAX_DEPTH],
  );
  const changed = rows.map((row) => row.user_id).sort((left, right) => left - right);
  if (options.bump !== false) {
    // No Team gains anything through an edge (a Team is never A), so no Core role moves: no `sessions`.
    await bumpPhiAuthorizationRevision(db, { siteId, userIds: changed });
  }
  /*
   * What group rules give follows the memberships in the same transaction (`entitlement-group-rules.mts`):
   * every write that moves a membership, an edge or a retirement ends here, with these people's rows as they
   * now stand. Their direct rows too, so a person who joined or left directly is judged as well as one whose
   * derived rows moved.
   */
  await syncPhisGroupRuleEntitlements(db, siteId, { userIds: ids }, options.providers);
  return changed;
}

/**
 * After a group was retired or put back in service: the derived rows of everybody it reaches, rewritten.
 * Takes the shared lock itself, so the caller only needs the transaction. `bumpAll` also moves the revision
 * of everybody reached, whether or not a derived row changed -- for the Add-on paths, whose direct members
 * lose or regain their claim with the group and which bumped nobody before.
 */
export async function refreshPhiNestingForGroups(
  db: Queryable,
  siteId: number,
  groupIds: readonly number[],
  options: { bumpAll?: boolean; providers: PhisInstalledProviders },
) {
  if (groupIds.length === 0) return [];
  await lockPhiGroupNesting(db, siteId, "shared");
  const reach = await listPhiNestingReachUserIds(db, siteId, groupIds);
  const changed = await recomputePhiNestedMemberships(db, siteId, reach, { bump: options.bumpAll !== true, providers: options.providers });
  if (options.bumpAll === true) await bumpPhiAuthorizationRevision(db, { siteId, userIds: reach });
  return changed;
}

/* ------------------------------------------------------------------------------------------------ */
/* Edges                                                                                            */
/* ------------------------------------------------------------------------------------------------ */

/** The longest chain of edges from a group, upward (`up`: what it is a member of) or downward. */
async function longestChain(db: Queryable, siteId: number, groupId: number, direction: "up" | "down") {
  const [from, to] = direction === "up" ? ["member_group_id", "group_id"] : ["group_id", "member_group_id"];
  const { rows } = await db.query<{ depth: number | null }>(
    `WITH RECURSIVE chain(group_id, depth) AS (
       SELECT $2::int, 0
       UNION
       SELECT edge.${to}, chain.depth + 1
       FROM chain
       JOIN phis.site_group_edges edge ON edge.site_id = $1 AND edge.${from} = chain.group_id
       -- Bounded beyond the limit, so a graph that broke the rules still ends.
       WHERE chain.depth <= $3
     )
     SELECT MAX(depth)::int AS depth FROM chain`,
    [siteId, groupId, PHI_GROUP_NESTING_MAX_DEPTH],
  );
  return rows[0]?.depth ?? 0;
}

/**
 * Makes B (`memberGroupId`) a member of A (`groupId`) at one level, or rewrites the level of that edge.
 *
 * Who may write which edge is the caller's question (the Site's administration writes into Core's groups,
 * an Add-on between its own); this decides what holds for every writer: both groups on the Site and in
 * service, A no Team -- a Team's rights reach its direct members only --, the edge not already another
 * provider's, and the graph's limits. Then the derived rows of everybody B reaches are rewritten, in the
 * same transaction.
 */
export async function writePhiGroupEdge(db: Queryable, input: {
  siteId: number;
  groupId: number;
  memberGroupId: number;
  membershipFlags: PhiGroupEdgeFlags;
  providerId: string;
  createdByUserId?: number | null;
  providers: PhisInstalledProviders;
}): Promise<PhiGroupEdgeRecord> {
  if (readPhiGroupEdgeFlags(input.membershipFlags) === null) {
    throw new PhiGroupNestingError("nesting_refused", "An edge carries Member, Author or Editor, never Manager.");
  }
  if (input.groupId === input.memberGroupId) {
    throw new PhiGroupNestingError("nesting_cycle", "A group cannot be a member of itself.");
  }
  return withPhiNestingTransaction(db, async (client) => {
    await lockPhiGroupNesting(client, input.siteId, "exclusive");
    const { rows: groups } = await client.query<{ id: number; kind: number; retired_at: Date | null }>(
      `SELECT id, kind, retired_at FROM phis.site_groups WHERE site_id = $1 AND id = ANY($2::int[])`,
      [input.siteId, [input.groupId, input.memberGroupId]],
    );
    const target = groups.find((group) => group.id === input.groupId);
    const member = groups.find((group) => group.id === input.memberGroupId);
    if (!target || !member) {
      throw new PhiGroupNestingError("nesting_refused", "Both groups have to be groups of this Site.");
    }
    if (target.retired_at != null || member.retired_at != null) {
      throw new PhiGroupNestingError("nesting_refused", "A retired group is nested into nothing and takes no member groups.");
    }
    if (target.kind === PhiSiteGroupKind.Team) {
      throw new PhiGroupNestingError("nesting_refused", "A Team takes no member groups: its rights reach the people in it, one by one.");
    }
    // A cycle: A is already, directly or not, a member of B.
    if (await reaches(client, input.siteId, input.groupId, input.memberGroupId)) {
      throw new PhiGroupNestingError("nesting_cycle", "The member group already contains this group; the edge would close a cycle.");
    }
    const depth = await longestChain(client, input.siteId, input.memberGroupId, "down") + 1
      + await longestChain(client, input.siteId, input.groupId, "up");
    if (depth > PHI_GROUP_NESTING_MAX_DEPTH) {
      throw new PhiGroupNestingError(
        "nesting_too_deep",
        `The edge would make a chain of ${depth} nested groups; at most ${PHI_GROUP_NESTING_MAX_DEPTH} are allowed.`,
      );
    }
    const { rows: counts } = await client.query<{ parents: number; members: number }>(
      `SELECT COUNT(*) FILTER (WHERE member_group_id = $3 AND group_id <> $2)::int AS parents,
              COUNT(*) FILTER (WHERE group_id = $2 AND member_group_id <> $3)::int AS members
       FROM phis.site_group_edges WHERE site_id = $1 AND (group_id = $2 OR member_group_id = $3)`,
      [input.siteId, input.groupId, input.memberGroupId],
    );
    if ((counts[0]?.parents ?? 0) >= PHI_GROUP_NESTING_MAX_PARENTS) {
      throw new PhiGroupNestingError(
        "nesting_fan_out",
        `The member group is already a member of ${PHI_GROUP_NESTING_MAX_PARENTS} groups.`,
      );
    }
    if ((counts[0]?.members ?? 0) >= PHI_GROUP_NESTING_MAX_MEMBER_GROUPS) {
      throw new PhiGroupNestingError(
        "nesting_fan_out",
        `The group already has ${PHI_GROUP_NESTING_MAX_MEMBER_GROUPS} member groups.`,
      );
    }
    const { rows } = await client.query<EdgeRow>(
      `INSERT INTO phis.site_group_edges AS edge (site_id, group_id, member_group_id, provider_id, membership_flags, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (site_id, group_id, member_group_id) DO UPDATE
         SET membership_flags = EXCLUDED.membership_flags, updated_at = NOW()
         -- An edge is rewritten by whoever wrote it, and by nobody else.
         WHERE edge.provider_id = EXCLUDED.provider_id
       RETURNING ${EDGE_COLUMNS}`,
      [input.siteId, input.groupId, input.memberGroupId, input.providerId, input.membershipFlags, input.createdByUserId ?? null],
    );
    if (!rows[0]) {
      throw new PhiGroupNestingError("nesting_refused", "This edge was written by another provider, which keeps it.");
    }
    await recomputePhiNestedMemberships(
      client, input.siteId, await listPhiNestingReachUserIds(client, input.siteId, [input.memberGroupId]),
      { providers: input.providers },
    );
    return mapEdge(rows[0]);
  });
}

/** Whether `to` is reachable upward from `from`: `from` is, directly or not, a member of `to`. */
async function reaches(db: Queryable, siteId: number, from: number, to: number) {
  const { rows } = await db.query<{ found: boolean }>(
    `WITH RECURSIVE up(group_id, depth) AS (
       SELECT $2::int, 0
       UNION
       SELECT edge.group_id, up.depth + 1
       FROM up
       JOIN phis.site_group_edges edge ON edge.site_id = $1 AND edge.member_group_id = up.group_id
       WHERE up.depth <= $4
     )
     SELECT EXISTS (SELECT 1 FROM up WHERE group_id = $3) AS found`,
    [siteId, from, to, PHI_GROUP_NESTING_MAX_DEPTH],
  );
  return rows[0]?.found === true;
}

/**
 * Ends the edge B -> A where `providerId` wrote it; false where there was none of that provider's. The
 * derived rows it implied go in the same transaction; rows a person holds in A of their own stay.
 */
export async function removePhiGroupEdge(db: Queryable, input: {
  siteId: number;
  groupId: number;
  memberGroupId: number;
  providerId: string;
  providers: PhisInstalledProviders;
}) {
  return withPhiNestingTransaction(db, async (client) => {
    await lockPhiGroupNesting(client, input.siteId, "exclusive");
    const { rowCount } = await client.query(
      `DELETE FROM phis.site_group_edges
       WHERE site_id = $1 AND group_id = $2 AND member_group_id = $3 AND provider_id = $4`,
      [input.siteId, input.groupId, input.memberGroupId, input.providerId],
    );
    if (!rowCount) return false;
    await recomputePhiNestedMemberships(
      client, input.siteId, await listPhiNestingReachUserIds(client, input.siteId, [input.memberGroupId]),
      { providers: input.providers },
    );
    return true;
  });
}

/**
 * Edges on one Site: those of one group in either direction (`groupId`), or those one provider wrote
 * (`providerId`), retired groups' included either way.
 */
export async function listPhiGroupEdges(
  db: Queryable,
  siteId: number,
  filter: { groupId: number } | { providerId: string },
) {
  const { rows } = "groupId" in filter
    ? await db.query<EdgeRow>(
      `SELECT ${EDGE_COLUMNS} FROM phis.site_group_edges
       WHERE site_id = $1 AND (group_id = $2 OR member_group_id = $2)
       ORDER BY id`,
      [siteId, filter.groupId],
    )
    : await db.query<EdgeRow>(
      `SELECT ${EDGE_COLUMNS} FROM phis.site_group_edges
       WHERE site_id = $1 AND provider_id = $2
       ORDER BY id`,
      [siteId, filter.providerId],
    );
  return rows.map(mapEdge);
}

/** One edge of a group as its administration lists it: the group on the other end, named. */
export type PhiGroupEdgeView = PhiGroupEdgeRecord & {
  /** The group on the other end: the member group in `memberGroups`, the group gained in `memberOf`. */
  other: { id: number; key: string; name: string; providerId: string; kind: number; retired: boolean };
};

/**
 * A group's edges in both directions, each with the group on its other end: `memberGroups` (the groups
 * nested into it) and `memberOf` (the groups it is nested into), retired groups included -- their edges are
 * still there and come back with them.
 */
export async function listPhiGroupEdgeViews(db: Queryable, siteId: number, groupId: number) {
  const { rows } = await db.query<EdgeRow & {
    other_id: number; other_key: string; other_name: string; other_provider_id: string; other_kind: number;
    other_retired: boolean;
  }>(
    `SELECT ${EDGE_COLUMNS.split(", ").map((column) => `edge.${column}`).join(", ")},
            other.id AS other_id, other.key AS other_key, other.name AS other_name,
            other.provider_id AS other_provider_id, other.kind AS other_kind,
            other.retired_at IS NOT NULL AS other_retired
     FROM phis.site_group_edges edge
     JOIN phis.site_groups other
       ON other.site_id = edge.site_id
      AND other.id = CASE WHEN edge.group_id = $2 THEN edge.member_group_id ELSE edge.group_id END
     WHERE edge.site_id = $1 AND (edge.group_id = $2 OR edge.member_group_id = $2)
     ORDER BY LOWER(other.name), other.id`,
    [siteId, groupId],
  );
  const views = rows.map((row): PhiGroupEdgeView => ({
    ...mapEdge(row),
    other: {
      id: row.other_id, key: row.other_key, name: row.other_name, providerId: row.other_provider_id,
      kind: row.other_kind, retired: row.other_retired,
    },
  }));
  return {
    memberGroups: views.filter((view) => view.groupId === groupId),
    memberOf: views.filter((view) => view.memberGroupId === groupId),
  };
}
