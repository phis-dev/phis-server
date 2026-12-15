import type { Pool, PoolClient } from "pg";

import { PhisEntitlementFlag, type PhisEntitlementGroupRule } from "@phis/contracts/entitlements";
import type { PhisProductId } from "@phis/contracts/products";

import { withPoolTransaction } from "../lib/db-transaction.ts";
import { splitPhisProductId } from "../lib/addons/product-draft.ts";
import { PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED } from "../lib/constants/server-addons.ts";
import {
  PHIS_GROUP_RULE_REFERENCE_PREFIX,
  PhisEntitlementOriginFlag,
  describePhisInstalledProviders,
  findPhisGroupRuleDrift,
  syncPhisGroupRuleEntitlements,
  type PhisInstalledProvider,
  type PhisInstalledProviders,
} from "./entitlement-group-rule-sync.mts";
import { lockPhiGroupNesting } from "./site-group-nesting-lock.mts";

/**
 * "Members of this group hold this product" (`entitlements:v1` group rules, `PhisEntitlementGroupRule`; owner
 * 2026-12-15).
 *
 * A rule is a row of `entitlement_group_rules`. What it gives is an ordinary entry in `entitlements`, of Core's
 * source (`PHIS_ENTITLEMENT_CORE_SOURCE`) under a reference of Core's own (`group-rule:<rule>:<subject>`), with
 * a row in `entitlement_group_origins` that says so: the entry's `origin` is `group`, and no source's `update`
 * or `revoke` reaches it (`updateEntitlement` passes it by, `grantEntitlement` refuses Core's references).
 * One entry per rule and subject, however many ways the subject is in the group.
 *
 * The entries follow the memberships on the write path, in the transaction that moved them: every write of a
 * membership, an edge or a retirement ends in `recomputePhiNestedMemberships`, which hands its people here
 * (`syncPhisGroupRuleEntitlements`). Joining gives the entry (or takes a revoked one back into force), leaving
 * revokes it and nothing else the subject holds. A rule set on a group that has members gives each of them an
 * entry in the rule's own transaction, one statement for all; removing it revokes what it gave. A product
 * that moves to `active` (`products.mts`: a supplier's move, its supplier back on, a declared product
 * registered) gives the members of the rules on it what they are due, in the move's transaction. A member
 * counts as the authorization projection counts them (`projectPhiEffectiveGroupClaims`): only while the
 * group's provider and the row's source provider are available on the Site. What changes without a write --
 * a membership that runs out (`valid_until`), one that ends with the person's Site membership, a provider
 * that stops or starts being available -- and what a write could not give, the job `entitlements.expire`
 * settles (`reconcilePhisGroupRuleEntitlements`): it revokes what is no longer due and gives what is due
 * and missing.
 *
 * Each change marks the entry's `entitlement.changed` owed (origin flag `EventOwed`). The listeners are read
 * from the installed manifests, which the database layer does not have and the CLI reads from disk, so the
 * events are written to the outbox afterwards, in batches, by `announcePhisGroupRuleEntitlements`: right after
 * the write where the server made it, and by `entitlements.expire` for whatever is still owed.
 *
 * Every write takes the Site's nesting lock (`site-group-nesting-lock.mts`): shared on the membership paths,
 * which hold it already, exclusive for a rule's set and removal and for a product's move to `active`, so a
 * rule never misses a member who joins while it is written.
 *
 * Plain `.mts` with the queryable passed in, as the nesting is: the CLI retires and restores an Add-on's groups
 * and sets rules for staff, and has to give and take as the server does.
 */

type Queryable = Pick<Pool | PoolClient, "query">;

export {
  PHIS_GROUP_RULE_REFERENCE_PREFIX,
  PhisEntitlementOriginFlag,
  describePhisInstalledProviders,
  syncPhisGroupRuleEntitlements,
  type PhisInstalledProvider,
  type PhisInstalledProviders,
};

/** How many entries' events one batch of `announcePhisGroupRuleEntitlements` writes. */
const ANNOUNCE_BATCH = 500;
/** How many people one run of `reconcilePhisGroupRuleEntitlements` judges. */
const DRIFT_BATCH = 500;

/** A rule as Core keeps it: the contract's fields, the Site, and the person staff acted as (null: an Add-on, the shell). */
export type PhisStoredGroupRule = PhisEntitlementGroupRule & { siteId: number; setByUserId: number | null };

type RuleRow = {
  id: number; site_id: number; group_id: number; product: string; set_by: string; set_by_user_id: number | null; created_at: Date;
};

const RULE_COLUMNS = "r.id, r.site_id, r.group_id, r.product, r.set_by, r.set_by_user_id, r.created_at";

function mapRule(row: RuleRow): PhisStoredGroupRule {
  return {
    id: row.id,
    siteId: row.site_id,
    groupId: row.group_id,
    product: row.product as PhisProductId,
    setBy: row.set_by,
    setByUserId: row.set_by_user_id,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * A Site's group rules in id order: every one, those on `product`, or what one Add-on may see
 * (`visibleTo`): the rules on its own groups and those on products it supplies, whoever set them.
 */
export async function listPhisGroupRules(db: Queryable, input: {
  siteId: number;
  product?: PhisProductId | null;
  groupId?: number | null;
  visibleTo?: string | null;
}): Promise<PhisStoredGroupRule[]> {
  const { rows } = await db.query<RuleRow>(
    `SELECT ${RULE_COLUMNS}
     FROM phis.entitlement_group_rules r
     JOIN phis.site_groups g ON g.id = r.group_id AND g.site_id = r.site_id
     WHERE r.site_id = $1
       AND ($2::text IS NULL OR r.product = $2)
       AND ($3::int IS NULL OR r.group_id = $3)
       AND ($4::text IS NULL OR g.provider_id = $4 OR regexp_replace(r.product, ':[^:]+$', '') = $4)
     ORDER BY r.id`,
    [input.siteId, input.product ?? null, input.groupId ?? null, input.visibleTo ?? null],
  );
  return rows.map(mapRule);
}

/** Why a rule was not written (`setPhisGroupRule`); the capability and the CLI word them. */
export type PhisGroupRuleRefusal =
  | "no-group"
  | "no-product"
  | "foreign-group"
  | "group-retired"
  | "product-inactive";

/**
 * Makes the members of a group hold a product (`setGroupRule`): an upsert, so the rule that exists is answered
 * and nothing changes. Under the Site's nesting lock (exclusive) and with the group and the product read under
 * a share lock: the group on this Site, in service, and -- where `provider` is given -- that provider's own; the
 * product on this Site and `active`. A new rule gives every member an entry in the same transaction. Whether
 * the setter may grant the product at all is the caller's question, as for `grant`.
 */
export async function setPhisGroupRule(pool: Pool, input: {
  siteId: number;
  groupId: number;
  product: PhisProductId;
  setBy: string;
  setByUserId: number | null;
  /** The group has to be this provider's (an Add-on's own); absent for staff, who set rules on any group. */
  provider?: string | null;
  providers: PhisInstalledProviders;
}): Promise<{ rule: PhisStoredGroupRule; created: boolean } | PhisGroupRuleRefusal> {
  return withPoolTransaction(pool, async (client) => {
    await lockPhiGroupNesting(client, input.siteId, "exclusive");
    const { rows: groups } = await client.query<{ provider_id: string; retired_at: Date | null }>(
      `SELECT provider_id, retired_at FROM phis.site_groups WHERE site_id = $1 AND id = $2 FOR SHARE`,
      [input.siteId, input.groupId],
    );
    const group = groups[0];
    if (!group) return "no-group";
    const { supplier, key } = splitPhisProductId(input.product);
    const { rows: products } = await client.query<{ state: string }>(
      `SELECT state FROM phis.products WHERE site_id = $1 AND supplier_addon_id = $2 AND key = $3 FOR SHARE`,
      [input.siteId, supplier, key],
    );
    if (!products[0]) return "no-product";
    if (input.provider != null && group.provider_id !== input.provider) return "foreign-group";
    const { rows: existing } = await client.query<RuleRow>(
      `SELECT ${RULE_COLUMNS} FROM phis.entitlement_group_rules r WHERE r.site_id = $1 AND r.group_id = $2 AND r.product = $3`,
      [input.siteId, input.groupId, input.product],
    );
    if (existing[0]) return { rule: mapRule(existing[0]), created: false };
    if (group.retired_at !== null) return "group-retired";
    if (products[0].state !== "active") return "product-inactive";
    const { rows } = await client.query<RuleRow>(
      `INSERT INTO phis.entitlement_group_rules AS r (site_id, group_id, product, set_by, set_by_user_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${RULE_COLUMNS}`,
      [input.siteId, input.groupId, input.product, input.setBy, input.setByUserId],
    );
    const rule = mapRule(rows[0]!);
    await syncPhisGroupRuleEntitlements(client, input.siteId, { ruleIds: [rule.id] }, input.providers);
    return { rule, created: true };
  });
}

/**
 * Ends the rule on a group and product and revokes every entry it gave (`removeGroupRule`), whoever set it;
 * null where there is none. `foreign-group` where `provider` is given and the group is another provider's.
 * The entries keep their origin -- they were given by the group -- and are owed their event.
 */
export async function removePhisGroupRule(pool: Pool, input: {
  siteId: number;
  groupId: number;
  product: PhisProductId;
  provider?: string | null;
}): Promise<PhisStoredGroupRule | null | "foreign-group"> {
  return withPoolTransaction(pool, async (client) => {
    await lockPhiGroupNesting(client, input.siteId, "exclusive");
    const { rows: groups } = await client.query<{ provider_id: string }>(
      `SELECT provider_id FROM phis.site_groups WHERE site_id = $1 AND id = $2`,
      [input.siteId, input.groupId],
    );
    if (!groups[0]) return null;
    if (input.provider != null && groups[0].provider_id !== input.provider) return "foreign-group";
    const { rows } = await client.query<RuleRow>(
      `SELECT ${RULE_COLUMNS} FROM phis.entitlement_group_rules r
       WHERE r.site_id = $1 AND r.group_id = $2 AND r.product = $3 FOR UPDATE`,
      [input.siteId, input.groupId, input.product],
    );
    if (!rows[0]) return null;
    const rule = mapRule(rows[0]);
    // Revoked while the origin still names the rule; deleting the rule then leaves the origin its group.
    await client.query(
      `WITH revoked AS (
         UPDATE phis.entitlements e
         SET flags = e.flags | ${PhisEntitlementFlag.Revoked}, updated_at = NOW()
         FROM phis.entitlement_group_origins o
         WHERE o.rule_id = $1 AND e.id = o.entitlement_id AND (e.flags & ${PhisEntitlementFlag.Revoked}) = 0
         RETURNING e.id
       )
       UPDATE phis.entitlement_group_origins o
       SET flags = o.flags | ${PhisEntitlementOriginFlag.EventOwed}
       FROM revoked WHERE o.entitlement_id = revoked.id`,
      [rule.id],
    );
    await client.query(`DELETE FROM phis.entitlement_group_rules WHERE id = $1`, [rule.id]);
    return rule;
  });
}

/**
 * Writes the owed `entitlement.changed` of group rules' entries to the outbox, for one Site or every one, in
 * batches of `ANNOUNCE_BATCH`, each batch one statement that clears its marks and writes its events together
 * -- an event is written or still owed, never lost. Rows another transaction holds are left to the next call.
 * `listeners` is the caller's reading of the installed manifests; the events are those `enqueueEntitlementChanged`
 * writes -- per subject and product, the parts of a bundle reached too, for the listeners asked for and
 * configured on the Site -- for every subject of the batch at once. Answers the Sites that now have
 * something to deliver.
 */
export async function announcePhisGroupRuleEntitlements(pool: Pool, input: {
  listeners: readonly string[];
  siteId?: number | null;
  /** At most this many batches; absent, until nothing is owed. */
  maxBatches?: number;
}): Promise<number[]> {
  const sites = new Set<number>();
  for (let batch = 0; input.maxBatches === undefined || batch < input.maxBatches; batch += 1) {
    const { rows } = await pool.query<{ cleared: number; sites: number[] }>(
      `WITH RECURSIVE owed AS (
         SELECT o.entitlement_id FROM phis.entitlement_group_origins o
         WHERE (o.flags & ${PhisEntitlementOriginFlag.EventOwed}) <> 0 AND ($1::smallint IS NULL OR o.site_id = $1)
         ORDER BY o.entitlement_id
         LIMIT ${ANNOUNCE_BATCH}
         FOR UPDATE SKIP LOCKED
       ),
       cleared AS (
         UPDATE phis.entitlement_group_origins o
         SET flags = o.flags & ~${PhisEntitlementOriginFlag.EventOwed}
         FROM owed WHERE o.entitlement_id = owed.entitlement_id
         RETURNING o.entitlement_id, o.site_id
       ),
       announced AS (
         SELECT DISTINCT c.site_id, s.reference::text AS subject, e.product::text AS product
         FROM cleared c
         JOIN phis.entitlements e ON e.id = c.entitlement_id
         JOIN phis.entitlement_subjects s ON s.id = e.subject_id
       ),
       reach(site_id, subject, product) AS (
         SELECT site_id, subject, product FROM announced
         UNION
         SELECT r.site_id, r.subject, part.product::text
         FROM reach r
         JOIN phis.products b ON b.site_id = r.site_id
           AND b.supplier_addon_id = regexp_replace(r.product, ':[^:]+$', '') AND b.key = substring(r.product from '[^:]+$')
         CROSS JOIN LATERAL unnest(b.parts) AS part(product)
       ),
       written AS (
         INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payload)
         SELECT r.site_id, installed.addon_id, 'entitlement.changed', 'entitlement',
                jsonb_build_object('subject', r.subject, 'product', r.product)
         FROM reach r
         JOIN phis.site_server_addons installed ON installed.site_id = r.site_id
         WHERE installed.addon_id = ANY($2::text[])
           AND (installed.flags & ${PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED}) <> 0
           AND installed.configuration_status = 'ready'
         ORDER BY r.site_id, r.subject,
           EXISTS (SELECT 1 FROM announced a WHERE a.site_id = r.site_id AND a.subject = r.subject AND a.product = r.product) DESC,
           r.product COLLATE "C", installed.addon_id
         RETURNING 1
       )
       SELECT (SELECT COUNT(*) FROM cleared)::int AS cleared,
              ARRAY(SELECT DISTINCT site_id FROM cleared ORDER BY site_id)::int[] AS sites`,
      [input.siteId ?? null, input.listeners],
    );
    const written = rows[0]!;
    for (const siteId of written.sites) sites.add(siteId);
    if (written.cleared < ANNOUNCE_BATCH) break;
  }
  return [...sites];
}

/**
 * Settles the entries of group rules that no write settled (`findPhisGroupRuleDrift`): revokes what is no
 * longer due -- the membership ran out, the person left the Site with their rows, a provider is no longer
 * available -- and gives what is due and missing -- joined while the product was not `active`, a provider
 * available again. At most `DRIFT_BATCH` people a run, each Site under its nesting lock (shared) and the
 * people's Site memberships locked as the recompute locks them, then judged by `syncPhisGroupRuleEntitlements`.
 * Answers how many entries changed.
 */
export async function reconcilePhisGroupRuleEntitlements(pool: Pool, providers: PhisInstalledProviders): Promise<number> {
  const rows = await findPhisGroupRuleDrift(pool, providers, DRIFT_BATCH);
  const bySite = new Map<number, number[]>();
  for (const row of rows) bySite.set(row.site_id, [...bySite.get(row.site_id) ?? [], row.user_id]);
  let changed = 0;
  for (const [siteId, userIds] of bySite) {
    changed += await withPoolTransaction(pool, async (client) => {
      await lockPhiGroupNesting(client, siteId, "shared");
      await client.query(
        `SELECT user_id FROM phis.user_site_memberships
         WHERE site_id = $1 AND user_id = ANY($2::int[]) ORDER BY user_id FOR UPDATE`,
        [siteId, userIds],
      );
      return syncPhisGroupRuleEntitlements(client, siteId, { userIds }, providers);
    });
  }
  return changed;
}
