import type { Pool, PoolClient } from "pg";

import { PHIS_ENTITLEMENT_CORE_SOURCE, PhisEntitlementFlag } from "@phis/contracts/entitlements";

import { PHIS_PRODUCT_FLAG } from "../lib/constants/products.ts";
import { PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED, PHIS_ADDON_FLAG_GLOBALLY_ENABLED } from "../lib/constants/server-addons.ts";
import { PHI_CORE_GROUP_PROVIDER_ID } from "../lib/constants/site-groups.ts";
import { newEntitlementSubjectReference } from "./entitlement-subject-reference.mts";
import { lockPhiGroupNesting } from "./site-group-nesting-lock.mts";

/*
 * The write-path half of group rules (`entitlement-group-rules.mts`): what the membership recompute
 * (`site-group-nesting.mts`) and the product moves (`products.mts`) call in their own transactions. On its own
 * so the nesting, which every group write loads, does not load the entitlement reads with it;
 * `entitlements.mts` takes its reference prefix from here.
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
 * An installed Add-on as the capability snapshot (`composePhisCapabilitySnapshot`) holds it before it asks the
 * database: in the desired state, enabled in the build, no capability clash, with what its registry row has to
 * match. Whether it is available on a Site is then the database's half of the same judgement
 * (`availableProvidersSql`).
 */
export type PhisInstalledProvider = {
  readonly addonId: string;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly serverAbi: string;
  readonly manifestDigest: string;
  readonly migrationVersion: number;
};

/**
 * Reads the installed providers when a sync needs them -- only on a Site that has rules, so a membership write
 * on any other Site never reads the desired state. The server reads its installed manifest
 * (`readPhisInstalledProviders`), the CLI the desired state under its root.
 */
export type PhisInstalledProviders = () => readonly PhisInstalledProvider[];

/**
 * The providers of `installed` that the snapshot asks the database about: `eligible` is the snapshot's own
 * list (`listPhisSnapshotAddonIds`: enabled in the build, no clash) or the CLI's reading of the same.
 */
export function describePhisInstalledProviders(
  installed: Readonly<Record<string, {
    manifestDigest: string;
    manifest: { packageName: string; packageVersion: string; serverAbi: string; migrationVersion: number };
  }>>,
  eligible: readonly string[],
): PhisInstalledProvider[] {
  return eligible.flatMap((addonId) => {
    const entry = installed[addonId];
    return entry ? [{
      addonId,
      packageName: entry.manifest.packageName,
      packageVersion: entry.manifest.packageVersion,
      serverAbi: entry.manifest.serverAbi,
      manifestDigest: entry.manifestDigest,
      migrationVersion: entry.manifest.migrationVersion,
    }] : [];
  });
}

/** The installed providers as the JSON parameter `availableProvidersSql` reads. */
function installedProvidersParam(providers: PhisInstalledProviders) {
  return JSON.stringify(providers().map((provider) => ({
    addon_id: provider.addonId,
    package_name: provider.packageName,
    package_version: provider.packageVersion,
    server_abi: provider.serverAbi,
    manifest_digest: provider.manifestDigest,
    migration_version: provider.migrationVersion,
  })));
}

/**
 * `(site_id, provider_id)` of every Add-on available on a Site, for the Sites `siteCondition` (on `s`) admits:
 * the database's half of `composePhisCapabilitySnapshot`, so a group's members are relayed exactly where
 * `projectPhiEffectiveGroupClaims` grants their claims. The registry row exists, is globally enabled and
 * matches the installed manifest (package, version, ABI, manifest digest, migration level at least the
 * manifest's); the Site asked for the Add-on and its configuration is `ready`.
 */
function availableProvidersSql(installedRef: string, siteCondition: string) {
  return `SELECT s.site_id, s.addon_id AS provider_id
     FROM jsonb_to_recordset(${installedRef}::jsonb) AS c(addon_id text, package_name text, package_version text,
       server_abi text, manifest_digest text, migration_version int)
     JOIN phis.server_addons a ON a.addon_id = c.addon_id
     JOIN phis.site_server_addons s ON s.addon_id = c.addon_id
     WHERE ${siteCondition}
       AND (a.flags & ${PHIS_ADDON_FLAG_GLOBALLY_ENABLED}) <> 0
       AND a.package_name = c.package_name AND a.package_version = c.package_version AND a.server_abi = c.server_abi
       AND a.manifest_digest::text = c.manifest_digest AND a.migration_version >= c.migration_version
       AND (s.flags & ${PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED}) <> 0
       AND s.configuration_status = 'ready'`;
}

/** Whether a provider expression names Core or a provider `available` (rows of `availableProvidersSql`) has on `site`. */
const isAvailableSql = (provider: string, site: string) =>
  `(${provider} = '${PHI_CORE_GROUP_PROVIDER_ID}' OR EXISTS (
     SELECT 1 FROM available av WHERE av.site_id = ${site} AND av.provider_id = ${provider}))`;

/**
 * Who is due an entry of which rule: a valid membership row in the rule's group -- their own or one an edge
 * implies -- the group in service, and both the group's provider and the row's source provider available
 * (`projectPhiEffectiveGroupClaims` grants nothing else). Reads the CTE `available`; `where` narrows the rules
 * and members (`r`, `m`).
 */
const dueSql = (where: string) =>
  `SELECT DISTINCT r.site_id, r.id AS rule_id, r.group_id, r.product, m.user_id
   FROM phis.entitlement_group_rules r
   JOIN phis.site_groups g ON g.id = r.group_id AND g.site_id = r.site_id AND g.retired_at IS NULL
   JOIN phis.site_group_members m ON m.site_id = r.site_id AND m.group_id = r.group_id
     AND (m.valid_until IS NULL OR m.valid_until > NOW())
   WHERE ${where}
     AND ${isAvailableSql("g.provider_id", "r.site_id")}
     AND ${isAvailableSql("m.source_provider_id", "r.site_id")}`;

/** The product a row `row` names by its `product` column, in `phis.products` as `p`. */
const PRODUCT_OF = (row: string) =>
  `p.site_id = ${row}.site_id
   AND p.supplier_addon_id = regexp_replace(${row}.product, ':[^:]+$', '') AND p.key = substring(${row}.product from '[^:]+$')`;

/**
 * Brings the entries group rules give in line with the memberships as they stand, for some people
 * (`userIds`: every rule of the Site, these people) or some rules (`ruleIds`: every member of those rules'
 * groups). Inside the caller's transaction and under the nesting lock it holds. Answers how many entries
 * changed.
 *
 * A subject is due an entry of a rule as `dueSql` says. Due and without one: an entry is written where the
 * product is `active` (quantity 1 on a counted product, null otherwise; no end), and a revoked one is taken
 * back into force. Not due and in force: revoked. A product that is not `active` gives nothing new, and what
 * was given stays, as with any entry. Each change marks the entry's event owed.
 */
export async function syncPhisGroupRuleEntitlements(
  db: Queryable,
  siteId: number,
  scope: { userIds: readonly number[] } | { ruleIds: readonly number[] },
  providers: PhisInstalledProviders,
): Promise<number> {
  const userIds = "userIds" in scope ? [...scope.userIds] : null;
  const ruleIds = "ruleIds" in scope ? [...scope.ruleIds] : null;
  if ((userIds ?? ruleIds)!.length === 0) return 0;
  // Nothing is owed or held by a rule on a Site that has none: every live origin names a rule.
  const { rows: ruled } = await db.query(`SELECT 1 FROM phis.entitlement_group_rules WHERE site_id = $1 LIMIT 1`, [siteId]);
  if (ruled.length === 0) return 0;

  const params = [siteId, userIds, ruleIds, installedProvidersParam(providers)];
  const due = `available AS (${availableProvidersSql("$4", "s.site_id = $1")}),
     desired AS (${dueSql("r.site_id = $1 AND ($2::int[] IS NULL OR m.user_id = ANY($2::int[])) AND ($3::int[] IS NULL OR r.id = ANY($3::int[]))")})`;

  // The products these people are due are read under a share lock, as `grant` reads its own, so none is
  // removed or moved between; and everybody due an entry has a subject first, issued as `ensureEntitlementSubject` issues it.
  const { rows: subjectless } = await db.query<{ user_id: number }>(
    `WITH ${due},
     locked AS (
       SELECT p.id FROM phis.products p
       WHERE p.id IN (SELECT p.id FROM (SELECT DISTINCT site_id, product FROM desired) d JOIN phis.products p ON ${PRODUCT_OF("d")})
       ORDER BY p.id
       FOR SHARE OF p
     )
     SELECT DISTINCT d.user_id FROM desired d
     WHERE (SELECT COUNT(*) FROM locked) >= 0
       AND NOT EXISTS (SELECT 1 FROM phis.entitlement_subjects s WHERE s.site_id = $1 AND s.user_id = d.user_id)
     ORDER BY d.user_id`,
    params,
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
    `WITH ${due},
     held AS (
       SELECT o.entitlement_id, o.rule_id, s.user_id, e.flags
       FROM phis.entitlement_group_origins o
       JOIN phis.entitlements e ON e.id = o.entitlement_id
       JOIN phis.entitlement_subjects s ON s.id = o.subject_id
       WHERE o.site_id = $1 AND o.rule_id IS NOT NULL
         AND ($2::int[] IS NULL OR s.user_id = ANY($2::int[])) AND ($3::int[] IS NULL OR o.rule_id = ANY($3::int[]))
     ),
     active AS (
       SELECT DISTINCT d.product FROM desired d JOIN phis.products p ON ${PRODUCT_OF("d")} WHERE p.state = 'active'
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
       JOIN phis.products p ON ${PRODUCT_OF("d")} AND p.state = 'active'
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
    params,
  );
  return rows[0]?.changed ?? 0;
}

/**
 * Who on which Site holds an entry a rule no longer owes them, or is owed one they do not hold in force: the
 * people `entitlements.expire` hands to `syncPhisGroupRuleEntitlements`, at most `limit`. The first catches
 * what no write said -- a membership that ran out, a person who left the Site with their rows, a provider no
 * longer available; the second what a write could not give -- a person who joined while the product was not
 * `active`, a product that came back where its move could not take the nesting lock, a provider available again.
 * One statement over every Site with rules, on the same `dueSql` the sync applies, so what it finds the sync
 * settles and the next run does not find again.
 */
export async function findPhisGroupRuleDrift(
  db: Queryable,
  providers: PhisInstalledProviders,
  limit: number,
): Promise<{ site_id: number; user_id: number }[]> {
  const { rows: ruled } = await db.query(`SELECT 1 FROM phis.entitlement_group_rules LIMIT 1`);
  if (ruled.length === 0) return [];
  const { rows } = await db.query<{ site_id: number; user_id: number }>(
    `WITH available AS (${availableProvidersSql("$1", "s.site_id IN (SELECT site_id FROM phis.entitlement_group_rules)")}),
     desired AS (${dueSql("TRUE")}),
     held AS (
       SELECT o.site_id, o.rule_id, s.user_id
       FROM phis.entitlement_group_origins o
       JOIN phis.entitlements e ON e.id = o.entitlement_id AND (e.flags & ${PhisEntitlementFlag.Revoked}) = 0
       JOIN phis.entitlement_subjects s ON s.id = o.subject_id
       WHERE o.rule_id IS NOT NULL
     ),
     drift AS (
       SELECT h.site_id, h.user_id FROM held h
       WHERE NOT EXISTS (SELECT 1 FROM desired d WHERE d.rule_id = h.rule_id AND d.user_id = h.user_id)
       UNION
       SELECT d.site_id, d.user_id FROM desired d
       JOIN phis.products p ON ${PRODUCT_OF("d")} AND p.state = 'active'
       WHERE NOT EXISTS (SELECT 1 FROM held h WHERE h.rule_id = d.rule_id AND h.user_id = d.user_id)
     )
     SELECT site_id, user_id FROM drift ORDER BY site_id, user_id LIMIT ${Math.trunc(limit)}`,
    [installedProvidersParam(providers)],
  );
  return rows;
}

/**
 * Before products of `siteId` move to `active` (`products.mts`): the rules on them, with the Site's nesting lock
 * taken exclusive where there are any -- before the products' row locks, in the order every rule write takes
 * them (`setPhisGroupRule`: nesting, then the product), and exclusive so no member who joins meanwhile is
 * missed. The mover hands the rules to `syncPhisGroupRuleEntitlements` once the products are `active`. One
 * statement where no rule names the products.
 */
export async function lockPhisGroupRulesOfProducts(db: Queryable, siteId: number, products: readonly string[]): Promise<number[]> {
  if (products.length === 0) return [];
  const { rows } = await db.query<{ id: number }>(
    `SELECT id FROM phis.entitlement_group_rules WHERE site_id = $1 AND product = ANY($2::text[]) ORDER BY id`,
    [siteId, products],
  );
  if (rows.length > 0) await lockPhiGroupNesting(db, siteId, "exclusive");
  return rows.map((row) => row.id);
}
