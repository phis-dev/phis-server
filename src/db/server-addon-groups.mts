import type { Pool, PoolClient } from "pg";

import { phiSiteGroupInitialFlags } from "../lib/constants/site-groups.ts";
import type { PhisAddonGroupDescriptor } from "../lib/addons/contract.ts";
import type { PhisInstalledProviders } from "./entitlement-group-rule-sync.mts";
import { refreshPhiNestingForGroups, withPhiNestingTransaction } from "./site-group-nesting.mts";

/**
 * The groups an Add-on declared, on one Site.
 *
 * They live in `phis.site_groups` beside Core's own, told apart by `provider_id` rather than by a table
 * of their own. That is what makes them work everywhere without a second mechanism: the ladder, the
 * membership projection and the Site's group administration all read one table, and an Add-on's group
 * is a group like any other. Core already filters group claims against the available providers, so one
 * belonging to a removed Add-on stops granting anything on its own.
 *
 * Creation is idempotent, and removal is retirement rather than deletion. A retired group grants
 * nothing, but its key and its members stay -- so re-enabling an Add-on does not mean re-entering
 * everybody who was in it.
 */

type Queryable = Pick<Pool | PoolClient, "query">;

export type PhisAddonGroupAction = {
  key: string;
  groupId: number;
  action: "created" | "present" | "restored" | "retired" | "kind_differs";
};

export async function ensurePhisAddonSiteGroups(
  db: Queryable,
  input: { addonId: string; siteId: number; declared: PhisAddonGroupDescriptor[]; providers: PhisInstalledProviders },
): Promise<PhisAddonGroupAction[]> {
  /*
   * One transaction, because a group that comes back from retirement relays its members through its edges
   * again and gives its members their claim back: their derived rows and revisions move with it, or not at
   * all.
   */
  return withPhiNestingTransaction(db, async (client) => {
    const actions = await upsertPhisAddonSiteGroups(client, input);
    const restored = actions.filter((action) => action.action === "restored").map((action) => action.groupId);
    await refreshPhiNestingForGroups(client, input.siteId, restored, { bumpAll: true, providers: input.providers });
    return actions;
  });
}

async function upsertPhisAddonSiteGroups(
  db: Queryable,
  input: { addonId: string; siteId: number; declared: PhisAddonGroupDescriptor[] },
): Promise<PhisAddonGroupAction[]> {
  const actions: PhisAddonGroupAction[] = [];
  for (const group of input.declared) {
    /*
     * Harmless to run twice, which it has to be: enabling a Site runs it, and so does reconciling a
     * release whose manifest declares a group that did not exist before.
     *
     * A retired group comes back rather than staying dead -- retirement is what removal does, so a
     * group declared again is one somebody asked for again. It is read before the upsert because
     * RETURNING reports the row as it now is, and what is worth telling an operator is what it was.
     */
    const { rows: before } = await db.query<{ id: number; retired_at: string | null; kind: number }>(
      `SELECT id, retired_at, kind FROM phis.site_groups
        WHERE site_id = $1 AND provider_id = $2 AND key = $3`,
      [input.siteId, input.addonId, group.key],
    );
    // A group's kind is fixed when it is made: one asked for again under another kind is refused, not changed.
    if (before[0] && before[0].kind !== group.kind) {
      actions.push({ key: group.key, groupId: before[0].id, action: "kind_differs" });
      continue;
    }
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO phis.site_groups (site_id, provider_id, key, name, kind, flags)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (site_id, provider_id, key) DO UPDATE
         SET name = EXCLUDED.name,
             retired_at = NULL,
             updated_at = NOW()
       RETURNING id`,
      [input.siteId, input.addonId, group.key, group.name, group.kind, phiSiteGroupInitialFlags(group.kind)],
    );
    const existing = before[0];
    actions.push({
      key: group.key,
      groupId: rows[0]!.id,
      action: !existing ? "created" : existing.retired_at ? "restored" : "present",
    });
  }
  return actions;
}

/**
 * One group an Add-on asks for at runtime rather than declaring in its manifest.
 *
 * The same upsert the declared ones go through, and for the same reasons: asking twice is the way to
 * learn an id, and a retired group comes back rather than staying dead. What differs is only where the
 * key came from -- a manifest states a fixed set, and this is for the ones a Site produces as it runs,
 * one per vendor, per team, per tenant.
 */
export async function createPhisAddonSiteGroup(
  db: Queryable,
  input: {
    addonId: string; siteId: number; key: string; name: string; kind: PhisAddonGroupDescriptor["kind"]; providers: PhisInstalledProviders;
  },
) {
  const [action] = await ensurePhisAddonSiteGroups(db, {
    addonId: input.addonId,
    siteId: input.siteId,
    declared: [{ key: input.key, name: input.name, kind: input.kind }],
    providers: input.providers,
  });
  return action!;
}

/**
 * Retires one of an Add-on's own groups. Not deleting: a key that came back would inherit policies.
 *
 * Its members lose its claim and it stops relaying through its edges, so their derived rows are rewritten
 * and their revisions move in the same transaction -- the Add-on paths bumped nobody before (owner,
 * 2026-12-13). The edges stay: retiring does not unnest, and the group brings its nesting back with it.
 */
export async function retirePhisAddonSiteGroup(
  db: Queryable,
  input: { addonId: string; siteId: number; groupId: number; providers: PhisInstalledProviders },
) {
  return withPhiNestingTransaction(db, async (client) => {
    const { rows } = await client.query<{ id: number }>(
      `UPDATE phis.site_groups SET retired_at = NOW(), updated_at = NOW()
        WHERE provider_id = $1 AND site_id = $2 AND id = $3 AND retired_at IS NULL
       RETURNING id`,
      [input.addonId, input.siteId, input.groupId],
    );
    await refreshPhiNestingForGroups(client, input.siteId, rows.map((row) => row.id), { bumpAll: true, providers: input.providers });
    return rows.length > 0;
  });
}

/** Whether a group is this Add-on's to administer at all. Every writer asks before it writes. */
/** The key of one of an Add-on's live groups on a Site, or null when the group is not one. */
export async function readPhisAddonSiteGroupKey(
  db: Queryable,
  input: { addonId: string; siteId: number; groupId: number },
) {
  const { rows } = await db.query<{ key: string }>(
    `SELECT key FROM phis.site_groups
      WHERE provider_id = $1 AND site_id = $2 AND id = $3 AND retired_at IS NULL`,
    [input.addonId, input.siteId, input.groupId],
  );
  return rows[0]?.key ?? null;
}

export async function retirePhisAddonSiteGroups(
  db: Queryable,
  input: { addonId: string; siteId?: number; providers: PhisInstalledProviders },
): Promise<PhisAddonGroupAction[]> {
  // As one group: the members' derived rows and revisions move with the retirement.
  return withPhiNestingTransaction(db, async (client) => {
    const actions = await retireAllPhisAddonSiteGroups(client, input);
    const bySite = new Map<number, number[]>();
    for (const action of actions) bySite.set(action.siteId, [...bySite.get(action.siteId) ?? [], action.groupId]);
    for (const [siteId, groupIds] of bySite) {
      await refreshPhiNestingForGroups(client, siteId, groupIds, { bumpAll: true, providers: input.providers });
    }
    return actions.map(({ key, groupId, action }) => ({ key, groupId, action }));
  });
}

async function retireAllPhisAddonSiteGroups(
  db: Queryable,
  input: { addonId: string; siteId?: number },
) {
  const { rows } = await db.query<{ id: number; key: string; site_id: number }>(
    input.siteId === undefined
      ? `UPDATE phis.site_groups SET retired_at = NOW(), updated_at = NOW()
          WHERE provider_id = $1 AND retired_at IS NULL
         RETURNING id, key, site_id`
      : `UPDATE phis.site_groups SET retired_at = NOW(), updated_at = NOW()
          WHERE provider_id = $1 AND site_id = $2 AND retired_at IS NULL
         RETURNING id, key, site_id`,
    input.siteId === undefined ? [input.addonId] : [input.addonId, input.siteId],
  );
  return rows.map((row) => ({ key: row.key, groupId: row.id, siteId: row.site_id, action: "retired" as const }));
}

/** What one Add-on's groups are on one Site, for the capability that hands ids to a handler. */
export async function readPhisAddonSiteGroups(
  db: Queryable,
  input: { addonId: string; siteId: number },
) {
  const { rows } = await db.query<{ id: number; key: string; name: string }>(
    `SELECT id, key, name FROM phis.site_groups
      WHERE provider_id = $1 AND site_id = $2 AND retired_at IS NULL
      ORDER BY key`,
    [input.addonId, input.siteId],
  );
  return rows;
}
