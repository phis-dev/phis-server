import type { Pool, PoolClient } from "pg";

import { PHIS_ENTITLEMENT_CORE_SOURCE, PhisEntitlementFlag } from "@phis/contracts/entitlements";

import { PHIS_PRODUCT_FLAG } from "../lib/constants/products.ts";
import { newEntitlementSubjectReference } from "./entitlement-subject-reference.mts";

/*
 * The write-path half of group rules (`entitlement-group-rules.mts`): what the membership recompute
 * (`site-group-nesting.mts`) calls in its own transaction. On its own so the nesting, which every group write
 * loads, does not load the entitlement reads with it; `entitlements.mts` takes its reference prefix from here.
 */

type Queryable = Pick<Pool | PoolClient, "query">;

/** The prefix of every reference Core gives a group rule's entry; Core's own grants may not use it (`grantEntitlement`). */
export const PHIS_GROUP_RULE_REFERENCE_PREFIX = "group-rule:";

/** `entitlement_group_origins.flags`. */
export const PhisEntitlementOriginFlag = {
  /** The entry changed and its `entitlement.changed` is not yet in the outbox. */
  EventOwed: 1 << 0,
} as const;

/**
 * Brings the entries group rules give in line with the memberships as they stand, for some people
 * (`userIds`: every rule of the Site, these people) or some rules (`ruleIds`: every member of those rules'
 * groups). Inside the caller's transaction and under the nesting lock it holds. Answers how many entries
 * changed.
 *
 * A subject is due an entry of a rule while it has a valid membership row in the rule's group -- its own or
 * one an edge implies -- and the group is in service. Due and without one: an entry is written where the
 * product is `active` (quantity 1 on a counted product, null otherwise; no end), and a revoked one is taken
 * back into force. Not due and in force: revoked. A product that is not `active` gives nothing new, and what
 * was given stays, as with any entry. Each change marks the entry's event owed.
 */
export async function syncPhisGroupRuleEntitlements(
  db: Queryable,
  siteId: number,
  scope: { userIds: readonly number[] } | { ruleIds: readonly number[] },
): Promise<number> {
  const userIds = "userIds" in scope ? [...scope.userIds] : null;
  const ruleIds = "ruleIds" in scope ? [...scope.ruleIds] : null;
  if ((userIds ?? ruleIds)!.length === 0) return 0;
  // Nothing is owed or held by a rule on a Site that has none: every live origin names a rule.
  const { rows: ruled } = await db.query(`SELECT 1 FROM phis.entitlement_group_rules WHERE site_id = $1 LIMIT 1`, [siteId]);
  if (ruled.length === 0) return 0;

  const desired = `SELECT DISTINCT r.id AS rule_id, r.group_id, r.product, m.user_id
     FROM phis.entitlement_group_rules r
     JOIN phis.site_groups g ON g.id = r.group_id AND g.site_id = r.site_id AND g.retired_at IS NULL
     JOIN phis.site_group_members m ON m.site_id = r.site_id AND m.group_id = r.group_id
       AND (m.valid_until IS NULL OR m.valid_until > NOW())
     WHERE r.site_id = $1 AND ($2::int[] IS NULL OR m.user_id = ANY($2::int[])) AND ($3::int[] IS NULL OR r.id = ANY($3::int[]))`;

  // The products are read under a share lock, as `grant` reads its own, so none is removed or locked between.
  await db.query(
    `SELECT p.id FROM phis.products p
     JOIN phis.entitlement_group_rules r ON r.site_id = p.site_id
       AND p.supplier_addon_id = regexp_replace(r.product, ':[^:]+$', '') AND p.key = substring(r.product from '[^:]+$')
     WHERE r.site_id = $1 AND ($2::int[] IS NULL OR r.id = ANY($2::int[]))
     ORDER BY p.id
     FOR SHARE OF p`,
    [siteId, ruleIds],
  );

  // Everybody due an entry has a subject first: one is issued as `ensureEntitlementSubject` issues it.
  const { rows: subjectless } = await db.query<{ user_id: number }>(
    `SELECT DISTINCT d.user_id FROM (${desired}) d
     WHERE NOT EXISTS (SELECT 1 FROM phis.entitlement_subjects s WHERE s.site_id = $1 AND s.user_id = d.user_id)
     ORDER BY d.user_id`,
    [siteId, userIds, ruleIds],
  );
  if (subjectless.length > 0) {
    await db.query(
      `INSERT INTO phis.entitlement_subjects (site_id, user_id, reference)
       SELECT $1::smallint, u.user_id, u.reference FROM unnest($2::int[], $3::text[]) AS u(user_id, reference)
       ON CONFLICT (site_id, user_id) DO NOTHING`,
      [siteId, subjectless.map((row) => row.user_id), subjectless.map(() => newEntitlementSubjectReference())],
    );
  }

  const { rows } = await db.query<{ changed: number }>(
    `WITH desired AS (${desired}),
     held AS (
       SELECT o.entitlement_id, o.rule_id, s.user_id, e.flags
       FROM phis.entitlement_group_origins o
       JOIN phis.entitlements e ON e.id = o.entitlement_id
       JOIN phis.entitlement_subjects s ON s.id = o.subject_id
       WHERE o.site_id = $1 AND o.rule_id IS NOT NULL
         AND ($2::int[] IS NULL OR s.user_id = ANY($2::int[])) AND ($3::int[] IS NULL OR o.rule_id = ANY($3::int[]))
     ),
     active AS (
       SELECT DISTINCT d.product FROM desired d
       JOIN phis.products p ON p.site_id = $1
         AND p.supplier_addon_id = regexp_replace(d.product, ':[^:]+$', '') AND p.key = substring(d.product from '[^:]+$')
       WHERE p.state = 'active'
     ),
     revoked AS (
       UPDATE phis.entitlements e
       SET flags = e.flags | ${PhisEntitlementFlag.Revoked}, updated_at = NOW()
       FROM held h
       WHERE e.id = h.entitlement_id AND (h.flags & ${PhisEntitlementFlag.Revoked}) = 0
         AND NOT EXISTS (SELECT 1 FROM desired d WHERE d.rule_id = h.rule_id AND d.user_id = h.user_id)
       RETURNING e.id
     ),
     revived AS (
       UPDATE phis.entitlements e
       SET flags = e.flags & ~${PhisEntitlementFlag.Revoked}, starts_at = NOW(), updated_at = NOW()
       FROM held h
       JOIN desired d ON d.rule_id = h.rule_id AND d.user_id = h.user_id
       WHERE e.id = h.entitlement_id AND (h.flags & ${PhisEntitlementFlag.Revoked}) <> 0
         AND d.product IN (SELECT product FROM active)
       RETURNING e.id
     ),
     fresh AS (
       SELECT d.rule_id, d.group_id, d.product, s.id AS subject_id,
              '${PHIS_GROUP_RULE_REFERENCE_PREFIX}' || d.rule_id || ':' || s.reference AS reference,
              CASE WHEN (p.flags & ${PHIS_PRODUCT_FLAG.Counted}) <> 0 THEN 1 END AS quantity
       FROM desired d
       JOIN phis.entitlement_subjects s ON s.site_id = $1 AND s.user_id = d.user_id
       JOIN phis.products p ON p.site_id = $1 AND p.state = 'active'
         AND p.supplier_addon_id = regexp_replace(d.product, ':[^:]+$', '') AND p.key = substring(d.product from '[^:]+$')
       WHERE NOT EXISTS (SELECT 1 FROM held h WHERE h.rule_id = d.rule_id AND h.user_id = d.user_id)
     ),
     inserted AS (
       INSERT INTO phis.entitlements (site_id, subject_id, product, source, reference, quantity)
       SELECT $1::smallint, f.subject_id, f.product, '${PHIS_ENTITLEMENT_CORE_SOURCE}', f.reference, f.quantity FROM fresh f
       ON CONFLICT (site_id, source, product, reference) DO NOTHING
       RETURNING id, subject_id, reference
     ),
     originated AS (
       INSERT INTO phis.entitlement_group_origins (entitlement_id, site_id, rule_id, group_id, subject_id, flags)
       SELECT i.id, $1::smallint, f.rule_id, f.group_id, i.subject_id, ${PhisEntitlementOriginFlag.EventOwed}
       FROM inserted i JOIN fresh f ON f.reference = i.reference
       RETURNING entitlement_id
     ),
     marked AS (
       UPDATE phis.entitlement_group_origins o
       SET flags = o.flags | ${PhisEntitlementOriginFlag.EventOwed}
       WHERE o.entitlement_id IN (SELECT id FROM revoked UNION ALL SELECT id FROM revived)
       RETURNING o.entitlement_id
     )
     SELECT ((SELECT COUNT(*) FROM marked) + (SELECT COUNT(*) FROM originated))::int AS changed`,
    [siteId, userIds, ruleIds],
  );
  return rows[0]?.changed ?? 0;
}
