import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import {
  PHIS_ENTITLEMENT_CORE_SOURCE,
  PhisEntitlementFlag,
  PhisEntitlementStateFlag,
  type PhisEntitlement,
  type PhisEntitlementDelivery,
  type PhisEntitlementDeliveryLink,
  type PhisEntitlementDeliveryState,
  type PhisEntitlementEntryName,
  type PhisEntitlementReplaced,
  type PhisEntitlementStanding,
  type PhisEntitlementState,
  type PhisEntitlementSubject,
} from "@phis/contracts/entitlements";
import type { PhisProductId } from "@phis/contracts/products";
import { PhisPaymentSubscriptionFlag } from "@phis/contracts/payments";

import { withPoolTransaction } from "../lib/db-transaction.ts";
import { PHIS_ENTITLEMENT_LIST_MAX, PHIS_ENTITLEMENT_SOURCE_FLAG_ALL_PRODUCTS, PHIS_PRODUCT_FLAG } from "../lib/constants/products.ts";
import { PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED } from "../lib/constants/server-addons.ts";
import { splitPhisProductId } from "../lib/addons/product-draft.ts";
import { PhisEntitlementError } from "../lib/addons/entitlement-error.ts";
import { phisUuidParam } from "./uuid-param.mts";
import { ENTRY_PRODUCT_JOIN_SQL, claimProductDeliverer, readProductDeliverer } from "./products.mts";
import { newEntitlementSubjectReference } from "./entitlement-subject-reference.mts";

import { PHIS_GROUP_RULE_REFERENCE_PREFIX } from "./entitlement-group-rule-sync.mts";
import { PhiUserAccountFlag } from "../lib/constants/user-account-flags.ts";

/** Pool or client alike: every read here is equally correct inside a caller's transaction and outside. */
type DbQueryable = Pick<PoolClient, "query">;

/**
 * Who is entitled to what (`entitlements:v1`, SERVER_ADDONS.md).
 *
 * Three tables. A **subject** is the reference Core hands out for one person on one Site, so no Add-on
 * holds a user id for this. An **entry** is one source's statement that a subject holds a product,
 * unique by the source's own reference, which is what makes stating it twice harmless. A **source** row
 * is the Site operator allowing a source to write, for every product or for the products of named
 * suppliers.
 *
 * Whether an entry counts is never stored. It follows from the two flags, the two instants and its
 * product -- which has to exist and not be locked -- read by the database's clock, so an entry that ends
 * tonight stops counting without anybody writing to it; the one thing an ending needs is its event,
 * which `announceEndedEntitlements` owes once per entry.
 */

/** An entry counts while neither flag is set, it has started, and it has not ended. */
const BLOCKING_FLAGS = PhisEntitlementFlag.Revoked | PhisEntitlementFlag.Suspended;
/**
 * What an entry bound to a subscription follows, read from the subscription's record on every use.
 * `period` is the latest paid period, null until the first payment is captured or, under `invoice`, the
 * first period settled. It counts until that period's end, and -- while the subscription has not ended --
 * through the grace after it (`BOUND_COUNTS_UNTIL_SQL`; none once it is cancelled at its period end, since no
 * renewal is coming for the grace to wait on): the subscription's own `graceDays` after the paid end, or the
 * open period's `graceEndsAt` where that is later -- the moment the open period fails, which under `invoice`
 * counts from its invoice's due date and, for the first period, holds an entry nothing was paid for yet from
 * the start. Read from the same records, so an applied change or a linked invoice that moves the grace needs
 * no write here. The end the entry shows is the paid period's, without the grace.
 */
const PAID_END_SQL = `(SELECT (sx.record->'period'->>'endsAt')::timestamptz FROM phis.payment_subscriptions sx WHERE sx.id = e.subscription_id)`;
const BOUND_COUNTS_UNTIL_SQL = `(SELECT CASE
    WHEN sx.record->>'status' = 'canceled' OR sx.record->>'endedAt' IS NOT NULL
      OR (COALESCE((sx.record->>'flags')::int, 0) & ${PhisPaymentSubscriptionFlag.CancelAtPeriodEnd}) <> 0
    THEN (sx.record->'period'->>'endsAt')::timestamptz
    ELSE GREATEST((sx.record->'period'->>'endsAt')::timestamptz + (sx.record->>'graceDays')::int * INTERVAL '1 day',
      (SELECT (px.record->>'graceEndsAt')::timestamptz FROM phis.payment_subscription_periods px
       WHERE px.subscription_id = sx.id AND px.period_index = COALESCE((sx.record->'period'->>'index')::int + 1, 0)
         AND px.record->>'status' = 'open'))
  END
  FROM phis.payment_subscriptions sx WHERE sx.id = e.subscription_id)`;
const SHOWN_END_SQL = `COALESCE(e.ends_at, ${PAID_END_SQL})`;
/**
 * The instant a bound entry's payment is overdue from (`PhisEntitlementStateFlag.InGrace`): the paid period's
 * end -- except under the collection mode `invoice`, where it is the due date of the open period's linked
 * invoice (its `graceEndsAt` less the subscription's grace, never before the period starts), and never before
 * the paid end, since a period still paid counts by its payment. Under `invoice` a period without a linked
 * invoice is overdue for nobody (NULL): a renewal invoice not yet issued, or not yet due, is not overdue,
 * whatever its `dueDays`. NULL for an entry without a subscription.
 */
const OVERDUE_SINCE_SQL = `(SELECT CASE WHEN sx.record->'collection'->>'mode' = 'invoice' THEN
    (SELECT GREATEST((px.record->>'startsAt')::timestamptz,
        (px.record->>'graceEndsAt')::timestamptz - (sx.record->>'graceDays')::int * INTERVAL '1 day',
        (sx.record->'period'->>'endsAt')::timestamptz)
     FROM phis.payment_subscription_periods px
     WHERE px.subscription_id = sx.id AND px.period_index = COALESCE((sx.record->'period'->>'index')::int + 1, 0)
       AND px.record->>'status' = 'open' AND px.record->>'documentId' IS NOT NULL)
    ELSE (sx.record->'period'->>'endsAt')::timestamptz END
  FROM phis.payment_subscriptions sx WHERE sx.id = e.subscription_id)`;
/**
 * A bound entry that renews (`PhisEntitlementStateFlag.Renews`): its subscription has not ended and is not
 * cancelled at its period end -- `past_due` included. An unbound entry never renews.
 */
const RENEWS_SQL = `(e.subscription_id IS NOT NULL AND EXISTS (SELECT 1 FROM phis.payment_subscriptions sx WHERE sx.id = e.subscription_id
  AND sx.record->>'status' <> 'canceled' AND sx.record->>'endedAt' IS NULL
  AND (COALESCE((sx.record->>'flags')::int, 0) & ${PhisPaymentSubscriptionFlag.CancelAtPeriodEnd}) = 0))`;
/** An entry that never stops counting: one without a subscription and without a written end. */
const OPEN_ENDED_SQL = `(e.subscription_id IS NULL AND e.ends_at IS NULL)`;
/**
 * The instant an entry stops counting, the one rule behind `standing`, the state's `until` and the expiry
 * job: an unbound entry's written end, a bound one's `BOUND_COUNTS_UNTIL_SQL`. Null for an open-ended
 * entry, and for a bound one without a paid period, which counts for nothing.
 */
const COUNTS_UNTIL_SQL = `(CASE WHEN e.subscription_id IS NULL THEN e.ends_at ELSE ${BOUND_COUNTS_UNTIL_SQL} END)`;

const VALID_SQL = `((e.flags & ${BLOCKING_FLAGS}) = 0 AND e.starts_at <= NOW()
  AND (${OPEN_ENDED_SQL} OR COALESCE(${COUNTS_UNTIL_SQL} > NOW(), FALSE))
  AND EXISTS (SELECT 1 FROM phis.products vp WHERE ${ENTRY_PRODUCT_JOIN_SQL("e", "vp")} AND vp.state <> 'locked'))`;

/**
 * `PhisEntitlement.standing`: `valid` exactly where `VALID_SQL` holds, otherwise the first reason that
 * applies in the contract's order -- the flags, the product, the start, the end. A product that no longer
 * exists counts as locked: it passes nothing on, as a locked one does.
 */
const STANDING_SQL = `(CASE
  WHEN (e.flags & ${PhisEntitlementFlag.Revoked}) <> 0 THEN 'revoked'
  WHEN (e.flags & ${PhisEntitlementFlag.Suspended}) <> 0 THEN 'suspended'
  WHEN NOT EXISTS (SELECT 1 FROM phis.products vp WHERE ${ENTRY_PRODUCT_JOIN_SQL("e", "vp")} AND vp.state <> 'locked') THEN 'product-locked'
  WHEN e.starts_at > NOW() THEN 'not-started'
  WHEN NOT (${OPEN_ENDED_SQL} OR COALESCE(${COUNTS_UNTIL_SQL} > NOW(), FALSE)) THEN 'ended'
  ELSE 'valid' END)`;

/**
 * The suppliers' delivery reports on an entry (`PhisEntitlement.delivery`), one per product, in product id
 * order -- byte order, as the contract's ids are ASCII -- and an empty list until one reports.
 */
const DELIVERY_SQL = `COALESCE((SELECT jsonb_agg(jsonb_build_object('product', d.product, 'state', d.state, 'link', d.link,
    'reportedAt', to_char(d.reported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY d.product COLLATE "C")
  FROM phis.entitlement_deliveries d WHERE d.entitlement_id = e.id), '[]'::jsonb)`;

/** The group an entry was given by (`PhisEntitlement.origin` `group`, `entitlement_group_origins`), else NULL. */
const ORIGIN_GROUP_SQL = `(SELECT o.group_id FROM phis.entitlement_group_origins o WHERE o.entitlement_id = e.id)`;

const ENTRY_COLUMNS = `e.id, e.product, s.reference AS subject, e.source, e.reference, e.starts_at, ${SHOWN_END_SQL} AS ends_at, e.subscription_id::text AS subscription_id,
  e.replaces_product, e.replaces_reference, e.quantity, e.flags, ${STANDING_SQL} AS standing, ${DELIVERY_SQL} AS delivery, ${ORIGIN_GROUP_SQL} AS origin_group_id,
  e.created_at, e.updated_at`;

/**
 * The products whose entries speak for each product in `products` (a `text[]`) of the Site in `site`: the
 * product itself and every bundle that contains it through the `parts` in force, directly or through
 * nested bundles (a bundle's holder holds its parts), each row keeping the product it was reached from
 * (`asked`), so one walk answers for several products. `passing` narrows the walk to products that pass a
 * holding on -- not locked -- for the answer; the plain walk is for listing entries, valid or not. Parts are
 * kept acyclic by the product directory, and `UNION` would end the walk regardless.
 */
const holdersSql = (site: string, products: string, passing: boolean) => {
  const unlocked = (alias: string) => (passing ? ` AND ${alias}.state <> 'locked'` : "");
  const start = passing
    ? `SELECT a.product, a.product FROM (SELECT DISTINCT unnest(${products}) AS product) a
       WHERE EXISTS (SELECT 1 FROM phis.products tp WHERE tp.site_id = ${site}
         AND tp.supplier_addon_id = regexp_replace(a.product, ':[^:]+$', '') AND tp.key = substring(a.product from '[^:]+$')${unlocked("tp")})`
    : `SELECT a.product, a.product FROM (SELECT DISTINCT unnest(${products}) AS product) a`;
  return `holders(asked, product) AS (
       ${start}
       UNION
       SELECT h.asked, b.supplier_addon_id || ':' || b.key
       FROM holders h
       JOIN phis.products b ON b.site_id = ${site} AND h.product = ANY(b.parts)${unlocked("b")}
     )`;
};

type EntryRow = {
  id: number;
  product: string;
  subject: string;
  source: string;
  reference: string;
  starts_at: Date;
  ends_at: Date | null;
  subscription_id: string | null;
  replaces_product: string | null;
  replaces_reference: string | null;
  quantity: number | null;
  flags: number;
  standing: PhisEntitlementStanding;
  delivery: PhisEntitlementDelivery[];
  origin_group_id: number | null;
  created_at: Date;
  updated_at: Date;
};

function mapEntry(row: EntryRow): PhisEntitlement {
  return {
    id: row.id,
    product: row.product as PhisProductId,
    subject: row.subject,
    source: row.source,
    origin: row.origin_group_id === null ? { kind: "source" } : { kind: "group", groupId: row.origin_group_id },
    reference: row.reference,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at ? row.ends_at.toISOString() : null,
    subscriptionId: row.subscription_id,
    replaces: row.replaces_product !== null && row.replaces_reference !== null
      ? { product: row.replaces_product as PhisProductId, reference: row.replaces_reference } : null,
    quantity: row.quantity,
    flags: row.flags,
    delivery: row.delivery,
    standing: row.standing,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** The subject of one person on one Site, issued on first asking and the same ever after. */
export async function ensureEntitlementSubject(db: Pool, siteId: number, userId: number): Promise<PhisEntitlementSubject> {
  await db.query(
    `INSERT INTO phis.entitlement_subjects (site_id, user_id, reference)
     VALUES ($1::smallint, $2::int, $3)
     ON CONFLICT (site_id, user_id) DO NOTHING`,
    [siteId, userId, newEntitlementSubjectReference()],
  );
  const { rows } = await db.query<{ reference: string }>(
    `SELECT reference FROM phis.entitlement_subjects WHERE site_id = $1 AND user_id = $2`,
    [siteId, userId],
  );
  return rows[0]!.reference;
}

/**
 * The subject of a member of the Site, issued on first asking as `ensureEntitlementSubject` issues it;
 * null for a user who is not a member, who is issued none. For staff acting on a person's behalf
 * (`entitlements:v1` `subjectForUser`); whether they may is the caller's question.
 */
export async function ensureMemberEntitlementSubject(db: Pool, siteId: number, userId: number): Promise<PhisEntitlementSubject | null> {
  const member = `EXISTS (SELECT 1 FROM phis.user_site_memberships m WHERE m.site_id = $1 AND m.user_id = $2)`;
  await db.query(
    `INSERT INTO phis.entitlement_subjects (site_id, user_id, reference)
     SELECT $1::smallint, $2::int, $3 WHERE ${member}
     ON CONFLICT (site_id, user_id) DO NOTHING`,
    [siteId, userId, newEntitlementSubjectReference()],
  );
  const { rows } = await db.query<{ reference: string }>(
    `SELECT s.reference FROM phis.entitlement_subjects s WHERE s.site_id = $1 AND s.user_id = $2 AND ${member}`,
    [siteId, userId],
  );
  return rows[0]?.reference ?? null;
}

/** The row behind a reference, on this Site only: a reference of another Site is nobody here. */
export async function findEntitlementSubject(
  db: DbQueryable,
  siteId: number,
  reference: PhisEntitlementSubject,
): Promise<{ id: number; userId: number } | null> {
  const { rows } = await db.query<{ id: number; user_id: number }>(
    `SELECT id, user_id FROM phis.entitlement_subjects WHERE site_id = $1 AND reference = $2`,
    [siteId, reference],
  );
  return rows[0] ? { id: rows[0].id, userId: rows[0].user_id } : null;
}

/**
 * The user behind a subject of this Site while they are an enabled member of it and their account is enabled:
 * the person an insert may name as a row's owner (`ownerParameter`). `null` for anybody else, a reference of
 * another Site included.
 */
export async function findEnabledMemberOfEntitlementSubject(db: DbQueryable, siteId: number, reference: unknown): Promise<number | null> {
  if (typeof reference !== "string" || reference.length === 0 || reference.length > 40) return null;
  const { rows } = await db.query<{ user_id: number }>(
    `SELECT s.user_id FROM phis.entitlement_subjects s
     JOIN phis.user_site_memberships m ON m.user_id = s.user_id AND m.site_id = s.site_id AND (m.user_site_flags & 1) = 0
     JOIN phis.user_accounts u ON u.id = s.user_id AND (u.flags & $3::int) = 0
     WHERE s.site_id = $1 AND s.reference = $2`,
    [siteId, reference, PhiUserAccountFlag.Disabled],
  );
  return rows[0]?.user_id ?? null;
}

/** A user's subject reference on a Site, read without issuing one; null for a user who never had one. */
export async function findEntitlementSubjectReferenceOfUser(db: DbQueryable, siteId: number, userId: number): Promise<PhisEntitlementSubject | null> {
  const { rows } = await db.query<{ reference: string }>(`SELECT reference FROM phis.entitlement_subjects WHERE site_id = $1 AND user_id = $2`, [siteId, userId]);
  return rows[0]?.reference ?? null;
}

/** A user's subject row on a Site, read without issuing one; null for a user who never had one. */
export async function findEntitlementSubjectIdOfUser(db: DbQueryable, siteId: number, userId: number): Promise<number | null> {
  const { rows } = await db.query<{ id: number }>(`SELECT id FROM phis.entitlement_subjects WHERE site_id = $1 AND user_id = $2`, [siteId, userId]);
  return rows[0]?.id ?? null;
}

/**
 * The entries of a Site, narrowed to a subject, a product, or both; every source's, whatever their standing.
 * `subjectReferences` narrows to several subjects at once by their references, in the same one
 * statement -- a reference that is nobody on this Site matches no entry of it.
 *
 * `resolveBundles` with a product also lists the entries on every bundle that contains it, directly or
 * through nested bundles and whatever their state, each as it is. Without a product it changes nothing.
 *
 * Reads one entry past `PHIS_ENTITLEMENT_LIST_MAX`, so the caller can tell a listing that is whole from
 * one that would be longer, and refuse the second instead of answering a part of it.
 */
export async function listEntitlements(pool: Pool, input: {
  siteId: number;
  subjectId?: number | null;
  subjectReferences?: readonly PhisEntitlementSubject[] | null;
  product?: string | null;
  resolveBundles?: boolean;
}): Promise<PhisEntitlement[]> {
  const product = input.product ?? null;
  const bundles = product !== null && input.resolveBundles === true;
  const { rows } = await pool.query<EntryRow>(
    `${bundles ? `WITH RECURSIVE ${holdersSql("$1::smallint", "ARRAY[$3::text]", false)}` : ""}
     SELECT ${ENTRY_COLUMNS}
     FROM phis.entitlements e
     JOIN phis.entitlement_subjects s ON s.id = e.subject_id
     WHERE e.site_id = $1
       AND ($2::int IS NULL OR e.subject_id = $2)
       AND ($4::text[] IS NULL OR s.reference = ANY($4::text[]))
       AND ${bundles ? "e.product IN (SELECT product FROM holders)" : "($3::text IS NULL OR e.product = $3)"}
     ORDER BY e.id ASC
     LIMIT ${PHIS_ENTITLEMENT_LIST_MAX + 1}`,
    [input.siteId, input.subjectId ?? null, product, input.subjectReferences ?? null],
  );
  return rows.map(mapEntry);
}

/**
 * Whether a subject holds a product now.
 *
 * The entries that count are the valid ones on the product and on every bundle that contains it, directly
 * or through nested bundles: a bundle's holder holds its parts. A product that does not exist or is
 * locked entitles nobody and passes nothing on, so a locked part is held through no bundle and a locked
 * bundle gives none of its parts. `until` is the latest instant at which one of those entries stops
 * counting -- `COUNTS_UNTIL_SQL`, the rule `valid` follows, so for a bound entry its paid period's end plus
 * the grace and not the `endsAt` it shows -- and null as soon as one of them has no end; `via` names the products whose entries they are, the product itself first. Whether
 * quantities add up is the product's own word (its `Counted` bit), and only its own entries are summed --
 * a bundle is never counted. An entry another valid entry of the same subject and source `replaces` is left
 * out of the sum (`replaced`), so an upgrade does not count twice between the source's `grant` with
 * `replaces` and its revoking the old entry; it still holds the product meanwhile. One round trip;
 * `readEntitlementStates` for one product.
 */
export async function readEntitlementState(pool: Pool, input: {
  siteId: number;
  subjectId: number | null;
  product: PhisProductId;
}): Promise<PhisEntitlementState> {
  return (await readEntitlementStates(pool, { siteId: input.siteId, subjectId: input.subjectId, products: [input.product] }))[0]!;
}

/**
 * `readEntitlementState` for several products in one round trip: one answer per product asked for, in the
 * order asked, a product asked twice answered twice. The walk to the bundles starts from every product
 * asked for at once and keeps which one it started from (`holders.asked`), so each answer is the one its
 * own read would give. The caller bounds the list (`entitlements:v1` `checkMany`, at most 100).
 */
export async function readEntitlementStates(pool: Pool, input: {
  siteId: number;
  subjectId: number | null;
  products: readonly PhisProductId[];
}): Promise<PhisEntitlementState[]> {
  const nobody = (product: PhisProductId): PhisEntitlementState => ({ product, flags: 0, quantity: null, until: null, paidUntil: null, via: [] });
  if (input.subjectId === null || input.products.length === 0) {
    return input.products.map(nobody);
  }
  const { rows } = await pool.query<{
    product: string; entries: string | null; quantity: string | null; open_ended: boolean | null; until: Date | null; paid_until: Date | null; renews: boolean | null;
    in_grace: boolean | null; via: string[] | null; counted: boolean;
  }>(
    `WITH RECURSIVE ${holdersSql("$1::smallint", "$3::text[]", true)},
     replaced AS (
       SELECT DISTINCT e.source, e.replaces_product AS product, e.replaces_reference AS reference
       FROM phis.entitlements e
       WHERE e.site_id = $1 AND e.subject_id = $2 AND e.replaces_product IS NOT NULL AND ${VALID_SQL}
     ),
     held AS (
       SELECT h.asked, COUNT(*) AS entries,
              SUM(e.quantity) FILTER (WHERE e.product = h.asked AND NOT EXISTS (
                SELECT 1 FROM replaced rp WHERE rp.source = e.source AND rp.product = e.product AND rp.reference = e.reference
              )) AS quantity,
              BOOL_OR(${OPEN_ENDED_SQL}) AS open_ended, MAX(${COUNTS_UNTIL_SQL}) AS until, MAX(${SHOWN_END_SQL}) AS paid_until,
              BOOL_OR(${RENEWS_SQL}) AS renews, ARRAY_AGG(DISTINCT e.product) AS via,
              BOOL_AND(COALESCE(${OVERDUE_SINCE_SQL} <= NOW(), FALSE)) AS overdue
       FROM holders h
       JOIN phis.entitlements e ON e.site_id = $1 AND e.subject_id = $2 AND e.product = h.product
       WHERE ${VALID_SQL}
       GROUP BY h.asked
     )
     SELECT a.product, held.entries, held.quantity, held.open_ended, held.until, held.paid_until, held.renews, held.via,
            (NOT held.open_ended AND held.overdue AND held.until > NOW()) AS in_grace,
            COALESCE((cp.flags & ${PHIS_PRODUCT_FLAG.Counted}) <> 0, FALSE) AS counted
     FROM (SELECT DISTINCT unnest($3::text[]) AS product) a
     LEFT JOIN held ON held.asked = a.product
     LEFT JOIN phis.products cp ON cp.site_id = $1 AND cp.supplier_addon_id = regexp_replace(a.product, ':[^:]+$', '')
       AND cp.key = substring(a.product from '[^:]+$')`,
    [input.siteId, input.subjectId, input.products],
  );
  const byProduct = new Map(rows.map((row) => [row.product, row]));
  return input.products.map((product) => {
    const row = byProduct.get(product);
    const entitled = row !== undefined && Number(row.entries ?? 0) > 0;
    if (!row || !entitled) return nobody(product);
    const via = row.via ?? [];
    const own = via.includes(product);
    const bundles = via.filter((id) => id !== product).sort();
    return {
      product,
      // `InGrace`: what was paid has ended and the answer counts by the grace alone, by the database's clock.
      flags: PhisEntitlementStateFlag.Entitled | (row.renews ? PhisEntitlementStateFlag.Renews : 0) | (row.in_grace ? PhisEntitlementStateFlag.InGrace : 0),
      quantity: row.counted ? Number(row.quantity ?? 0) : null,
      until: !row.open_ended && row.until ? row.until.toISOString() : null,
      // The end of what was paid, without the grace: the latest end the counting entries show.
      paidUntil: !row.open_ended && row.paid_until ? row.paid_until.toISOString() : null,
      via: (own ? [product, ...bundles] : bundles) as PhisProductId[],
    };
  });
}

/**
 * Owes `entitlement.changed` to the listeners named, for one subject and the products whose entries changed.
 *
 * An entry on a bundle changes the answer for its parts too, so every part -- through the `parts` in
 * force, directly or through nested bundles, whatever their state -- is owed the event as well, once per
 * product however many of `products` lead to it. A part may be another supplier's; the recipients are the
 * same, every listener. In the transaction of the change, like every outbox row. The listeners are the
 * caller's reading of the installed manifests; the insert keeps those asked for and configured on this
 * Site.
 */
export async function enqueueEntitlementChanged(
  db: DbQueryable,
  input: { siteId: number; recipients: readonly string[]; subject: PhisEntitlementSubject; products: readonly string[]; parts?: boolean },
) {
  if (input.recipients.length === 0 || input.products.length === 0) {
    return;
  }
  await db.query(
    `WITH RECURSIVE reach(product) AS (
       SELECT unnest($4::text[])
       UNION
       SELECT part.product
       FROM reach r
       JOIN phis.products b ON b.site_id = $1
         AND b.supplier_addon_id = regexp_replace(r.product, ':[^:]+$', '') AND b.key = substring(r.product from '[^:]+$')
       CROSS JOIN LATERAL unnest(b.parts) AS part(product)
       WHERE $5::boolean
     )
     INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payload)
     SELECT $1::smallint, installed.addon_id, 'entitlement.changed', 'entitlement', jsonb_build_object('subject', $3::text, 'product', reach.product)
     FROM reach
     CROSS JOIN phis.site_server_addons installed
     WHERE installed.site_id = $1
       AND installed.addon_id = ANY($2::text[])
       AND (installed.flags & ${PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED}) <> 0
       AND installed.configuration_status = 'ready'
     ORDER BY reach.product = ANY($4::text[]) DESC, reach.product COLLATE "C", installed.addon_id`,
    [input.siteId, input.recipients, input.subject, input.products, input.parts !== false],
  );
}

/**
 * Owes `entitlement.changed` once more to one Add-on, for every subject that holds `product` on the Site now
 * (`entitlements:v1` `redeliver`): an Add-on that starts acting on a product only later catches up through
 * its own handler.
 *
 * The holders are the walk `readEntitlementStates` answers with -- the product itself, unlocked, and every
 * unlocked bundle that contains it -- and the valid entries on any of them, one row per subject. The event
 * names `product` and not the bundle an entry is on, because what the handler asks next is whether the
 * subject holds `product`. One `INSERT ... SELECT`: the subjects never pass through this process, however
 * many there are, and the dispatcher hands them on in its own batches. The rows are addressed to
 * `addonId` alone, as every outbox row is to one Add-on, so no other listener hears of it.
 *
 * A call while an earlier one for the same Add-on, product and Site is still owed queues nothing: those
 * rows carry `redelivery` (the id of the call that wrote them) in their payload, and one pending row of them
 * is enough to answer 0. The advisory lock makes two calls at once take turns at that question. Answers how
 * many subjects were queued; the caller checks who may ask.
 */
export async function redeliverEntitlementChanged(pool: Pool, input: {
  siteId: number;
  addonId: string;
  product: PhisProductId;
}): Promise<number> {
  return withPoolTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [JSON.stringify(["entitlement-redelivery", input.siteId, input.addonId, input.product])]);
    const { rowCount } = await client.query(
      `WITH RECURSIVE ${holdersSql("$1::smallint", "ARRAY[$3::text]", true)}
       INSERT INTO phis.addon_event_outbox (site_id, addon_id, event, subject_kind, payload)
       SELECT $1::smallint, installed.addon_id, 'entitlement.changed', 'entitlement',
              jsonb_build_object('subject', s.reference, 'product', $3::text, 'redelivery', $4::text)
       FROM phis.entitlement_subjects s
       JOIN phis.site_server_addons installed
         ON installed.site_id = $1 AND installed.addon_id = $2
        AND (installed.flags & ${PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED}) <> 0
        AND installed.configuration_status = 'ready'
       WHERE s.site_id = $1
         AND EXISTS (
           SELECT 1 FROM holders h
           JOIN phis.entitlements e ON e.site_id = $1 AND e.subject_id = s.id AND e.product = h.product
           WHERE ${VALID_SQL}
         )
         AND NOT EXISTS (
           SELECT 1 FROM phis.addon_event_outbox pending
           WHERE pending.addon_id = $2 AND pending.site_id = $1 AND pending.delivered_at IS NULL
             AND pending.event = 'entitlement.changed' AND pending.payload ? 'redelivery'
             AND pending.payload->>'product' = $3::text
         )
       ORDER BY s.id`,
      [input.siteId, input.addonId, input.product, randomUUID()],
    );
    return rowCount ?? 0;
  });
}

async function readEntry(db: DbQueryable, id: number) {
  const { rows } = await db.query<EntryRow>(
    `SELECT ${ENTRY_COLUMNS}
     FROM phis.entitlements e
     JOIN phis.entitlement_subjects s ON s.id = e.subject_id
     WHERE e.id = $1`,
    [id],
  );
  return mapEntry(rows[0]!);
}

/** `grant`'s `replaces` names an entry its source does not have on the Site. */
export class EntitlementReplacesMissingError extends Error {}

/**
 * A source's statement, written once.
 *
 * Idempotent on `(source, product, reference)`: the second call finds the first entry and answers it
 * unchanged, without an event, so a payment handler delivered twice entitles once -- also after the
 * product was withdrawn. A new entry needs its product to exist and be `active`, judged under a lock on
 * the product row so that it cannot be removed or moved between the check and the write; otherwise the
 * answer is null. `counted` is what the caller read the product to say, and is checked there again.
 *
 * `replaces` names the entry of the same source the new one takes the place of (`grant`'s `replaces`): it is
 * recorded on the new entry and nothing else, the old entry is not touched. `EntitlementReplacesMissingError`
 * where the source has no entry by that product and reference on this Site; the caller has refused the entry
 * being granted itself. A repeated grant answers the first entry whatever it names.
 */
export async function grantEntitlement(pool: Pool, input: {
  siteId: number;
  subjectId: number;
  product: PhisProductId;
  source: string;
  reference: string;
  startsAt: string | null;
  endsAt: string | null;
  quantity: number | null;
  counted: boolean;
  /** A subscription of this source, which has no written end. The caller has checked it is the source's own. */
  subscriptionId?: string | null;
  replaces?: { product: PhisProductId; reference: string } | null;
  listeners: readonly string[];
}): Promise<PhisEntitlement | null> {
  // Core's references of this shape are the entries group rules give; staff by hand writes none of them.
  if (input.source === PHIS_ENTITLEMENT_CORE_SOURCE && input.reference.startsWith(PHIS_GROUP_RULE_REFERENCE_PREFIX)) {
    throw new PhisEntitlementError("invalid_input",
      `A reference starting with "${PHIS_GROUP_RULE_REFERENCE_PREFIX}" is Core's own for the entries group rules give.`);
  }
  return withPoolTransaction(pool, async (client) => {
    const find = () => client.query<{ id: number }>(
      `SELECT id FROM phis.entitlements WHERE site_id = $1 AND source = $2 AND product = $3 AND reference = $4`,
      [input.siteId, input.source, input.product, input.reference],
    );
    const existing = await find();
    if (existing.rows[0]) return readEntry(client, existing.rows[0].id);

    const { supplier, key } = splitPhisProductId(input.product);
    const { rows: held } = await client.query<{ state: string; flags: number }>(
      `SELECT state, flags FROM phis.products WHERE site_id = $1 AND supplier_addon_id = $2 AND key = $3 FOR SHARE`,
      [input.siteId, supplier, key],
    );
    if (!held[0] || held[0].state !== "active") return null;
    if (((held[0].flags & PHIS_PRODUCT_FLAG.Counted) !== 0) !== input.counted) {
      throw new PhisEntitlementError("conflict", `${input.product} changed whether it counts while the entry was written; ask again.`);
    }
    const replaces = input.replaces ?? null;
    if (replaces) {
      // Any standing, a revoked one included: the source names what it moved from, which may be taken back already.
      const { rowCount } = await client.query(
        `SELECT 1 FROM phis.entitlements WHERE site_id = $1 AND source = $2 AND product = $3 AND reference = $4`,
        [input.siteId, input.source, replaces.product, replaces.reference],
      );
      if ((rowCount ?? 0) === 0) throw new EntitlementReplacesMissingError();
    }
    const inserted = await client.query<{ id: number }>(
      `INSERT INTO phis.entitlements (site_id, subject_id, product, source, reference, starts_at, ends_at, quantity, subscription_id, replaces_product, replaces_reference)
       VALUES ($1::smallint, $2::int, $3, $4, $5, COALESCE($6::timestamptz, NOW()), $7::timestamptz, $8::int, $9::uuid, $10, $11)
       ON CONFLICT (site_id, source, product, reference) DO NOTHING
       RETURNING id`,
      [input.siteId, input.subjectId, input.product, input.source, input.reference, input.startsAt, input.endsAt, input.quantity, input.subscriptionId ?? null,
        replaces?.product ?? null, replaces?.reference ?? null],
    );
    if (inserted.rows[0]) {
      const entry = await readEntry(client, inserted.rows[0].id);
      await enqueueEntitlementChanged(client, { siteId: input.siteId, recipients: input.listeners, subject: entry.subject, products: [entry.product] });
      return entry;
    }
    return readEntry(client, (await find()).rows[0]!.id);
  });
}

/**
 * Changes a source's own entry, found by the source's reference; null where it has none by that name.
 *
 * `undefined` leaves a column as it is, which is why the end and the quantity are passed with a "stated"
 * flag each: an end of `null` is a statement -- without an end -- and not the absence of one. `setFlags`
 * and `clearFlags` move `Suspended` only (the caller has checked it); `revoke` sets `Revoked`. `unbind`
 * takes the entry off its subscription: from then on it counts without an end, or until the end stated in
 * the same call, and an entry that was not bound is answered unchanged. A revoked entry is over and is not
 * changed. An ending that moved is owed its event again. An entry a group rule gave (origin `group`) is not
 * found: it follows the group, not its source.
 */
export async function updateEntitlement(pool: Pool, input: {
  siteId: number;
  source: string;
  product: PhisProductId;
  reference: string;
  endsAt?: string | null;
  quantity?: number | null;
  setFlags?: number;
  clearFlags?: number;
  unbind?: boolean;
  revoke?: boolean;
  listeners: readonly string[];
}): Promise<PhisEntitlement | null> {
  return withPoolTransaction(pool, async (client) => {
    // An entry a group rule gave is the group's (`entitlement_group_origins`): no source's update reaches it.
    const { rows: found } = await client.query<{ id: number; bound: boolean }>(
      `SELECT id, subscription_id IS NOT NULL AS bound FROM phis.entitlements e
       WHERE site_id = $1 AND source = $2 AND product = $3 AND reference = $4
         AND NOT EXISTS (SELECT 1 FROM phis.entitlement_group_origins o WHERE o.entitlement_id = e.id)
       FOR UPDATE`,
      [input.siteId, input.source, input.product, input.reference],
    );
    const entry = found[0];
    if (!entry) return null;
    // An entry that stays bound has no written end; its subscription decides. Unbound in the same call, it may.
    if (input.endsAt !== undefined && entry.bound && input.unbind !== true) {
      throw new PhisEntitlementError("invalid_state", "An entry bound to a subscription has no written end; its subscription decides.");
    }
    const unbind = input.unbind === true && entry.bound;
    const setFlags = input.revoke === true ? PhisEntitlementFlag.Revoked : input.setFlags ?? 0;
    const clearFlags = input.revoke === true ? 0 : input.clearFlags ?? 0;
    // Asked only to unbind an entry that follows no subscription: answered as it is, without an event.
    if (input.endsAt === undefined && input.quantity === undefined && setFlags === 0 && clearFlags === 0 && !unbind && input.revoke !== true) {
      return readEntry(client, entry.id);
    }
    const updated = await client.query<{ id: number }>(
      `UPDATE phis.entitlements e
       SET ends_at = CASE WHEN $2::boolean THEN $3::timestamptz WHEN $8::boolean THEN NULL ELSE e.ends_at END,
           ended_event_at = CASE WHEN $2::boolean OR $8::boolean THEN NULL ELSE e.ended_event_at END,
           subscription_id = CASE WHEN $8::boolean THEN NULL ELSE e.subscription_id END,
           quantity = CASE WHEN $4::boolean THEN $5::int ELSE e.quantity END,
           flags = (e.flags | $6::int) & ~$7::int,
           updated_at = NOW()
       WHERE e.id = $1
         AND ($9::boolean OR (e.flags & ${PhisEntitlementFlag.Revoked}) = 0)
       RETURNING e.id`,
      [
        entry.id,
        input.endsAt !== undefined, input.endsAt ?? null,
        input.quantity !== undefined, input.quantity ?? null,
        setFlags, clearFlags, unbind, input.revoke === true,
      ],
    );
    if (!updated.rows[0]) {
      return null;
    }
    const written = await readEntry(client, updated.rows[0].id);
    await enqueueEntitlementChanged(client, { siteId: input.siteId, recipients: input.listeners, subject: written.subject, products: [written.product] });
    return written;
  });
}

/**
 * Who reports a delivery: an Add-on -- the product's deliverer, else its supplier, and `declaresDelivery`
 * whether its manifest declares that it delivers (`entitlements.delivers`) -- or staff through Core, with
 * the person acting (`null`: the operator at the shell).
 */
export type EntitlementDeliveryReporter =
  | { kind: "addon"; addonId: string; declaresDelivery: boolean }
  | { kind: "staff"; userId: number | null };

/**
 * A report on how far one entry is delivered (`entitlements:v1` `reportDelivery`, or staff by hand). The
 * caller has read the link. Under the entry's row lock: `product` is the entry's own, or a part of the
 * bundle it is on through the `parts` in force, directly or through nested bundles; `not-part` otherwise.
 *
 * Who may report is decided here, under the product's row lock, so two Add-ons reporting at once cannot both
 * claim it: an Add-on that claimed the product's delivery (`products.deliverer_addon_id`) reports it, and
 * every other Add-on -- the supplier included -- is `claimed`. While nobody claimed it, its supplier reports
 * and claims nothing, and a declaring Add-on that is not the supplier claims it by this report (owed
 * `product.changed` to `productListeners`) -- `no-product` where the Site has no such product to claim; any
 * other Add-on is `forbidden`. Staff always report, and claim
 * nothing. The report replaces the previous one for that entry and product, with who made it; one that
 * changes nothing is not written and owes nothing. A change owes `entitlement.changed` for the entry's
 * subject and its own product only (a report changes no answer, so no part is told). `link` `"keep"` (staff
 * changing only the state) keeps the link the previous report has, and none where there was none. Answers the
 * entry as it now stands, or null where the Site has none by that id.
 */
export async function reportEntitlementDelivery(pool: Pool, input: {
  siteId: number;
  entryId: number;
  product: PhisProductId;
  state: PhisEntitlementDeliveryState;
  link: PhisEntitlementDeliveryLink | null | "keep";
  reporter: EntitlementDeliveryReporter;
  listeners: readonly string[];
  productListeners: readonly string[];
}): Promise<PhisEntitlement | null | "not-part" | "forbidden" | "claimed" | "no-product"> {
  return withPoolTransaction(pool, async (client) => {
    const { rows: found } = await client.query<{ id: number; product: string }>(
      `SELECT id, product FROM phis.entitlements WHERE id = $1 AND site_id = $2 FOR UPDATE`,
      [input.entryId, input.siteId],
    );
    const entry = found[0];
    if (!entry) return null;
    if (entry.product !== input.product) {
      const { rowCount } = await client.query(
        `WITH RECURSIVE parts(product) AS (
           SELECT part.product FROM phis.products b CROSS JOIN LATERAL unnest(b.parts) AS part(product)
           WHERE b.site_id = $1 AND b.supplier_addon_id = regexp_replace($2::text, ':[^:]+$', '') AND b.key = substring($2::text from '[^:]+$')
           UNION
           SELECT part.product FROM parts p
           JOIN phis.products b ON b.site_id = $1
             AND b.supplier_addon_id = regexp_replace(p.product, ':[^:]+$', '') AND b.key = substring(p.product from '[^:]+$')
           CROSS JOIN LATERAL unnest(b.parts) AS part(product)
         )
         SELECT 1 FROM parts WHERE product = $3 LIMIT 1`,
        [input.siteId, entry.product, input.product],
      );
      if ((rowCount ?? 0) === 0) return "not-part";
    }
    const reporter = input.reporter;
    if (reporter.kind === "addon") {
      const { supplier, key } = splitPhisProductId(input.product);
      const deliverer = await readProductDeliverer(client, input.siteId, input.product, true);
      if (deliverer.claimedBy !== null) {
        if (deliverer.claimedBy !== reporter.addonId) return "claimed";
      } else if (supplier !== reporter.addonId) {
        // Only a product that exists can be claimed; the claim and this report are one transaction.
        if (!reporter.declaresDelivery) return "forbidden";
        if (!deliverer.exists) return "no-product";
        await claimProductDeliverer(client, { siteId: input.siteId, supplier, key, addonId: reporter.addonId, listeners: input.productListeners });
      }
    }
    // `$7` keeps the previous report's link; a first report then has none.
    const link = `CASE WHEN $7::boolean THEN phis.entitlement_deliveries.link ELSE EXCLUDED.link END`;
    const { rowCount: changed } = await client.query(
      `INSERT INTO phis.entitlement_deliveries (entitlement_id, product, state, link, reporter, reported_by_user_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6::int)
       ON CONFLICT (entitlement_id, product) DO UPDATE SET state = EXCLUDED.state, link = ${link},
         reporter = EXCLUDED.reporter, reported_by_user_id = EXCLUDED.reported_by_user_id, reported_at = NOW()
       WHERE (phis.entitlement_deliveries.state, phis.entitlement_deliveries.link) IS DISTINCT FROM (EXCLUDED.state, ${link})`,
      [entry.id, input.product, input.state, input.link === null || input.link === "keep" ? null : JSON.stringify(input.link),
        reporter.kind === "addon" ? reporter.addonId : PHIS_ENTITLEMENT_CORE_SOURCE, reporter.kind === "staff" ? reporter.userId : null,
        input.link === "keep"],
    );
    const written = await readEntry(client, entry.id);
    if ((changed ?? 0) > 0) {
      await enqueueEntitlementChanged(client, { siteId: input.siteId, recipients: input.listeners, subject: written.subject, products: [written.product], parts: false });
    }
    return written;
  });
}

/**
 * Named entries in one read (`entitlements:v1` `listNamed`): one answer per name, in the order asked, the
 * entry of that source, reference and product, or null where there is none or it is not the named
 * subject's -- `fallbackSubject` (the acting person's) where a name gives none, and null for that name where
 * there is nobody either. The caller bounds the list.
 */
export async function listNamedEntitlements(pool: Pool, input: {
  siteId: number;
  entries: readonly PhisEntitlementEntryName[];
  fallbackSubject: PhisEntitlementSubject | null;
}): Promise<(PhisEntitlement | null)[]> {
  if (input.entries.length === 0) return [];
  const { rows } = await pool.query<EntryRow & { position: string }>(
    `SELECT n.position, ${ENTRY_COLUMNS}
     FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS n(source, reference, product, subject, position)
     JOIN phis.entitlements e ON e.site_id = $1 AND e.source = n.source AND e.reference = n.reference AND e.product = n.product
     JOIN phis.entitlement_subjects s ON s.id = e.subject_id AND s.reference = n.subject`,
    [
      input.siteId,
      input.entries.map((entry) => entry.source),
      input.entries.map((entry) => entry.reference),
      input.entries.map((entry) => entry.product),
      input.entries.map((entry) => entry.subject ?? input.fallbackSubject),
    ],
  );
  const byPosition = new Map(rows.map((row) => [Number(row.position), mapEntry(row)]));
  return input.entries.map((_, index) => byPosition.get(index + 1) ?? null);
}

/**
 * A member's display name on the entry's Site, as `userDisplayNameSql` reads it (`#<id>` where the profile names
 * nobody), for the user in `user`; NULL for a user who is no member of the Site.
 */
const memberNameSql = (site: string, user: string) => `(SELECT COALESCE(NULLIF(TRIM(up.display_name), ''),
    NULLIF(TRIM(CONCAT_WS(' ', up.first_name, up.last_name)), ''), '#' || um.user_id::text)
  FROM phis.user_site_memberships um LEFT JOIN phis.user_profiles up ON up.user_id = um.user_id
  WHERE um.site_id = ${site} AND um.user_id = ${user})`;

/** The reports on an entry with who made them, for staff: the product's title, the reporter and the person acting. */
const STAFF_DELIVERY_SQL = `COALESCE((SELECT jsonb_agg(jsonb_build_object('product', d.product, 'title', dp.title, 'state', d.state, 'link', d.link,
    'reportedAt', to_char(d.reported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'reporter', d.reporter,
    'userId', d.reported_by_user_id, 'name', ${memberNameSql("e.site_id", "d.reported_by_user_id")}) ORDER BY d.product COLLATE "C")
  FROM phis.entitlement_deliveries d
  LEFT JOIN phis.products dp ON dp.site_id = e.site_id AND dp.supplier_addon_id = regexp_replace(d.product, ':[^:]+$', '')
    AND dp.key = substring(d.product from '[^:]+$')
  WHERE d.entitlement_id = e.id), '[]'::jsonb)`;

/** Who made a delivery report, for staff: the Add-on or `@phis/server`, and for staff the person acting with their name. */
export type StaffEntitlementDeliveryReporter = { source: string; userId: number | null; name: string | null };

/**
 * One product an entry's delivery is reported for, for staff: the entry's own product, each part of the bundle it
 * is on (through the `parts` in force, nested bundles included), and any product a report names that is no part
 * any more. `delivery` is the report, `null` where nobody reported yet.
 */
export type StaffEntitlementDeliverable = {
  product: { id: PhisProductId; title: string | null };
  delivery: {
    state: PhisEntitlementDeliveryState;
    link: PhisEntitlementDeliveryLink | null;
    reportedAt: string;
    reporter: StaffEntitlementDeliveryReporter;
  } | null;
};

/** One entry as Accounting shows it to staff (`GET /api/site/accounting/entitlements`). */
export type StaffEntitlementEntry = {
  entryId: number;
  /** `title` `null` where the Site has no such product any more. */
  product: { id: PhisProductId; title: string | null };
  source: string;
  reference: string;
  standing: PhisEntitlementStanding;
  /** `PhisEntitlementFlag`. */
  flags: number;
  startsAt: string;
  endsAt: string | null;
  /**
   * When it stops counting: the written end, or for an entry bound to a subscription its paid period's end with
   * the grace while the subscription runs. `null` for an entry without an end and for a bound one with no paid
   * period yet (`standing` tells them apart).
   */
  until: string | null;
  subscription: { id: string; status: string; consumerAddonId: string } | null;
  quantity: number | null;
  replaces: PhisEntitlementReplaced | null;
  deliveries: StaffEntitlementDeliverable[];
  createdAt: string;
  updatedAt: string;
};

type StaffDeliveryRow = {
  product: string; title: string | null; state: PhisEntitlementDeliveryState; link: PhisEntitlementDeliveryLink | null;
  reportedAt: string; reporter: string; userId: number | null; name: string | null;
};

/**
 * A subject's entries for staff, newest first, a page at a time (`before`: the last entry id of the page
 * before; at most `limit`): every source's and standing, with the product's title, the subscription it follows,
 * until when it counts and, per product it delivers, the report with who made it. Answers one entry past
 * `limit` read, so the caller knows whether a next page exists. Two statements: the page, and one walk of the
 * bundles' parts for every product on it.
 */
export async function listStaffEntitlementsOfSubject(db: DbQueryable, input: {
  siteId: number;
  subjectId: number;
  before: number | null;
  limit: number;
}): Promise<{ entries: StaffEntitlementEntry[]; more: boolean }> {
  const { rows } = await db.query<EntryRow & { counts_until: Date | null; product_title: string | null; subscription_status: string | null;
    subscription_consumer: string | null; reports: StaffDeliveryRow[] }>(
    `SELECT ${ENTRY_COLUMNS}, ${COUNTS_UNTIL_SQL} AS counts_until, p.title AS product_title,
       ps.record->>'status' AS subscription_status, ps.consumer_addon_id AS subscription_consumer, ${STAFF_DELIVERY_SQL} AS reports
     FROM phis.entitlements e
     JOIN phis.entitlement_subjects s ON s.id = e.subject_id
     LEFT JOIN phis.products p ON ${ENTRY_PRODUCT_JOIN_SQL("e", "p")}
     LEFT JOIN phis.payment_subscriptions ps ON ps.id = e.subscription_id
     WHERE e.site_id = $1 AND e.subject_id = $2 AND ($3::int IS NULL OR e.id < $3)
     ORDER BY e.id DESC
     LIMIT $4`,
    [input.siteId, input.subjectId, input.before, input.limit + 1],
  );
  const more = rows.length > input.limit;
  const page = rows.slice(0, input.limit);
  const roots = [...new Set(page.map((row) => row.product))];
  const { rows: walked } = roots.length === 0 ? { rows: [] } : await db.query<{ root: string; product: string; title: string | null }>(
    `WITH RECURSIVE walk(root, product) AS (
       SELECT r, r FROM unnest($2::text[]) AS r
       UNION
       SELECT w.root, part.product FROM walk w
       JOIN phis.products b ON b.site_id = $1
         AND b.supplier_addon_id = regexp_replace(w.product, ':[^:]+$', '') AND b.key = substring(w.product from '[^:]+$')
       CROSS JOIN LATERAL unnest(b.parts) AS part(product)
     )
     SELECT w.root, w.product, t.title FROM walk w
     LEFT JOIN phis.products t ON t.site_id = $1
       AND t.supplier_addon_id = regexp_replace(w.product, ':[^:]+$', '') AND t.key = substring(w.product from '[^:]+$')
     WHERE w.product <> w.root`,
    [input.siteId, roots],
  );
  const partsOf = new Map<string, { id: string; title: string | null }[]>();
  for (const row of walked) partsOf.set(row.root, [...(partsOf.get(row.root) ?? []), { id: row.product, title: row.title }]);
  // Product ids are ASCII, so code unit order is the byte order the reports are in.
  const byId = (left: { id: string }, right: { id: string }) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  const entries = page.map((row): StaffEntitlementEntry => {
    const entry = mapEntry(row);
    const reports = new Map(row.reports.map((report) => [report.product, report]));
    const parts = [...(partsOf.get(row.product) ?? [])].sort(byId);
    const listed = new Set([row.product, ...parts.map((part) => part.id)]);
    const gone = row.reports.filter((report) => !listed.has(report.product)).map((report) => ({ id: report.product, title: report.title }));
    const deliveries = [{ id: row.product, title: row.product_title }, ...parts, ...gone].map((product): StaffEntitlementDeliverable => {
      const report = reports.get(product.id);
      return {
        product: { id: product.id as PhisProductId, title: product.title },
        delivery: report ? {
          state: report.state, link: report.link, reportedAt: report.reportedAt,
          reporter: { source: report.reporter, userId: report.userId, name: report.userId === null ? null : report.name },
        } : null,
      };
    });
    return {
      entryId: entry.id,
      product: { id: entry.product, title: row.product_title },
      source: entry.source,
      reference: entry.reference,
      standing: entry.standing,
      flags: entry.flags,
      startsAt: entry.startsAt,
      endsAt: entry.endsAt,
      until: row.counts_until ? row.counts_until.toISOString() : null,
      subscription: entry.subscriptionId !== null && row.subscription_status !== null && row.subscription_consumer !== null
        ? { id: entry.subscriptionId, status: row.subscription_status, consumerAddonId: row.subscription_consumer } : null,
      quantity: entry.quantity,
      replaces: entry.replaces,
      deliveries,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  });
  return { entries, more };
}

/** Whether a Site Page Scope is one of this Site's (a delivery link to a Site Page names one of its own). */
export async function isSitePageOf(db: DbQueryable, siteId: number, pageScopeId: number) {
  const { rowCount } = await db.query(`SELECT 1 FROM phis.site_page_scopes WHERE id = $1 AND site_id = $2`, [pageScopeId, siteId]);
  return (rowCount ?? 0) > 0;
}

/** Whether the Site's operator allowed this source to write the products of this supplier. */
export async function isEntitlementSourceAllowed(db: DbQueryable, siteId: number, supplier: string, source: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM phis.entitlement_sources
     WHERE site_id = $1 AND source = $2 AND ((flags & ${PHIS_ENTITLEMENT_SOURCE_FLAG_ALL_PRODUCTS}) <> 0 OR $3 = ANY(suppliers))`,
    [siteId, source, supplier],
  );
  return (rowCount ?? 0) > 0;
}

export type EntitlementSourceAllowance = {
  source: string;
  /** Every product of the Site; otherwise only those of `suppliers`. */
  allProducts: boolean;
  suppliers: string[];
  grantedByUserId: number | null;
  grantedAt: string;
};

export async function listEntitlementSources(db: DbQueryable, siteId: number): Promise<EntitlementSourceAllowance[]> {
  const { rows } = await db.query<{ source: string; flags: number; suppliers: string[]; granted_by_user_id: number | null; granted_at: Date }>(
    `SELECT source, flags, suppliers, granted_by_user_id, granted_at
     FROM phis.entitlement_sources
     WHERE site_id = $1
     ORDER BY source ASC`,
    [siteId],
  );
  return rows.map((row) => ({
    source: row.source,
    allProducts: (row.flags & PHIS_ENTITLEMENT_SOURCE_FLAG_ALL_PRODUCTS) !== 0,
    suppliers: row.suppliers,
    grantedByUserId: row.granted_by_user_id,
    grantedAt: row.granted_at.toISOString(),
  }));
}

/**
 * Allows a source to write on a Site: for every product (`suppliers` null) or for the products of exactly
 * the suppliers named, which replaces what was allowed before. Saying the same twice changes nothing.
 */
export async function allowEntitlementSource(pool: Pool, input: {
  siteId: number;
  source: string;
  suppliers: readonly string[] | null;
  grantedByUserId: number | null;
}) {
  const { rowCount } = await pool.query(
    `INSERT INTO phis.entitlement_sources (site_id, source, flags, suppliers, granted_by_user_id)
     VALUES ($1::smallint, $2, $3::int, $4::text[], $5::int)
     ON CONFLICT (site_id, source) DO UPDATE
       SET flags = EXCLUDED.flags, suppliers = EXCLUDED.suppliers,
           granted_by_user_id = EXCLUDED.granted_by_user_id, granted_at = NOW()
       WHERE (phis.entitlement_sources.flags, phis.entitlement_sources.suppliers) IS DISTINCT FROM (EXCLUDED.flags, EXCLUDED.suppliers)`,
    [input.siteId, input.source, input.suppliers === null ? PHIS_ENTITLEMENT_SOURCE_FLAG_ALL_PRODUCTS : 0,
      input.suppliers === null ? [] : [...input.suppliers].sort(), input.grantedByUserId],
  );
  return (rowCount ?? 0) > 0;
}

/** Takes the leave back. The entries the source wrote stay: they are statements about the past. */
export async function disallowEntitlementSource(pool: Pool, input: { siteId: number; source: string }) {
  const { rowCount } = await pool.query(
    `DELETE FROM phis.entitlement_sources WHERE site_id = $1 AND source = $2`,
    [input.siteId, input.source],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Owes the event of every entry that has ended since the last run, once each, and of every bound entry
 * whose paid period ended unpaid so that it now counts by its grace alone (`InGrace`), once per entry and
 * paid period.
 *
 * An ending and a grace's beginning are the two changes nobody writes. The listeners are the caller's
 * reading of the installed manifests, the same for every Site; the insert narrows them to each Site's own.
 * The marks and the outbox rows are one transaction, so an entry is announced or still owed, never lost.
 * A payment that clears the grace moves the paid end, which `writePhisPaymentSubscription` announces itself.
 * Answers the Sites that now have something to deliver.
 */
export async function announceEndedEntitlements(pool: Pool, listeners: readonly string[]): Promise<number[]> {
  return withPoolTransaction(pool, async (client) => {
    /*
     * A written end is announced once and a moved one again (`ended_event_at` is cleared with it). A bound
     * entry's end moves by itself when the subscription is renewed, so it is announced when its
     * `ended_event_at` is older than the instant it counts until: after a renewal the next expiry is later
     * than the last announcement and is owed again, and one announcement serves one expiry. Both branches
     * are `COUNTS_UNTIL_SQL` spelled out per kind, so each reaches its own partial index.
     */
    const { rows } = await client.query<{ site_id: number; subject: string; product: string }>(
      `UPDATE phis.entitlements e
       SET ended_event_at = NOW()
       FROM phis.entitlement_subjects s
       WHERE s.id = e.subject_id
         AND (e.flags & ${PhisEntitlementFlag.Revoked}) = 0
         AND (
           (e.subscription_id IS NULL AND e.ends_at IS NOT NULL AND e.ends_at <= NOW() AND e.ended_event_at IS NULL)
           OR (e.subscription_id IS NOT NULL AND ${BOUND_COUNTS_UNTIL_SQL} <= NOW()
               AND (e.ended_event_at IS NULL OR e.ended_event_at < ${BOUND_COUNTS_UNTIL_SQL}))
         )
       RETURNING e.site_id, s.reference AS subject, e.product`,
    );
    /*
     * A grace begins when the entry's payment is overdue (`OVERDUE_SINCE_SQL`: the paid end, or under `invoice`
     * the period invoice's due date) and the entry still counts. `grace_event_at` older than that instant owes
     * it again: after a renewal the next one lies beyond the last announcement, so one announcement serves one
     * period, as `ended_event_at` does for an ending.
     */
    const { rows: graced } = await client.query<{ site_id: number; subject: string; product: string }>(
      `UPDATE phis.entitlements e
       SET grace_event_at = NOW()
       FROM phis.entitlement_subjects s
       WHERE s.id = e.subject_id
         AND e.subscription_id IS NOT NULL
         AND (e.flags & ${BLOCKING_FLAGS}) = 0
         AND ${OVERDUE_SINCE_SQL} <= NOW() AND ${BOUND_COUNTS_UNTIL_SQL} > NOW()
         AND (e.grace_event_at IS NULL OR e.grace_event_at < ${OVERDUE_SINCE_SQL})
       RETURNING e.site_id, s.reference AS subject, e.product`,
    );
    // Two entries of one subject ending together change each answer once: the products are gathered per
    // Site and subject, and the parts they lead to are counted once among them.
    const ended = new Map<string, { siteId: number; subject: string; products: Set<string> }>();
    for (const row of [...rows, ...graced]) {
      const key = `${row.site_id}|${row.subject}`;
      const group = ended.get(key) ?? { siteId: row.site_id, subject: row.subject, products: new Set<string>() };
      group.products.add(row.product);
      ended.set(key, group);
    }
    for (const group of ended.values()) {
      await enqueueEntitlementChanged(client, { siteId: group.siteId, recipients: listeners, subject: group.subject, products: [...group.products] });
    }
    return [...new Set([...rows, ...graced].map((row) => row.site_id))];
  });
}

/** Whether the subscription exists on the Site and was created by this Add-on: a subscription belongs to its consumer. */
export async function isSubscriptionOfAddon(db: DbQueryable, siteId: number, subscriptionId: string, addonId: string) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM phis.payment_subscriptions WHERE site_id = $1 AND id = $2::uuid AND consumer_addon_id = $3`,
    [siteId, phisUuidParam(subscriptionId), addonId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Owes `entitlement.changed`, once per subject and product -- the parts of a bundle among them -- for the
 * unrevoked entries that follow a subscription. Called inside the transaction in which payments changes the subscription; `listeners` is
 * read only when there is something to announce.
 */
export async function announceSubscriptionEntitlements(db: DbQueryable, input: {
  siteId: number;
  subscriptionId: string;
  listeners: () => readonly string[];
}) {
  const { rows } = await db.query<{ subject: string; product: string }>(
    `SELECT DISTINCT s.reference AS subject, e.product
     FROM phis.entitlements e JOIN phis.entitlement_subjects s ON s.id = e.subject_id
     WHERE e.subscription_id = $1::uuid AND (e.flags & ${PhisEntitlementFlag.Revoked}) = 0`,
    [phisUuidParam(input.subscriptionId)],
  );
  if (rows.length === 0) return;
  const recipients = input.listeners();
  const bySubject = new Map<string, string[]>();
  for (const row of rows) bySubject.set(row.subject, [...bySubject.get(row.subject) ?? [], row.product]);
  for (const [subject, products] of bySubject) {
    await enqueueEntitlementChanged(db, { siteId: input.siteId, recipients, subject, products });
  }
}
