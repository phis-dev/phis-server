import type { Pool } from "pg";

import { PhisNoticeFlag } from "@phis/contracts/notices";
import { PhisSupportTicketStatus } from "@phis/contracts/support";
import { PhisSiteAddressFlags } from "@phis/contracts/users";
import { PhisMediaSpaceKind } from "../lib/constants/media-space-kinds.ts";
import { PHI_NOTIFICATION_FLAG_DROPPED, PHI_NOTIFICATION_MAX_ATTEMPTS } from "../lib/constants/notifications.ts";
import { SUPPORT_TICKET_EVENT_CLOSED } from "../lib/constants/support.ts";
import type { PhiDiscardedMediaObject } from "./media-discard-assets.mts";
import { sweepPhisAddonAssets } from "./server-addon-asset-sweep.mts";
import { supportTicketWindowEndSql, supportTicketWindowPassedSql } from "./support-requester-window.mts";

/**
 * The cleanup steps nobody waits for, written once.
 *
 * Two callers run each of these and neither owns the logic: the Core job of the same name
 * (`src/lib/jobs/core-jobs.ts`), which the clock starts, and the task of `phis maintain`
 * (`src/cli/maintain.mts`), which an operator starts by hand. Both hand in the pool, so the statements,
 * the windows and the bounds exist here and nowhere else.
 *
 * Every step is bounded, answers `dryRun` without changing anything, gives the same answer run twice,
 * and may run on two instances at once. A step that walks in a loop looks at `signal` between its
 * statements and stops there, so a run the scheduler gave up on does not go on in the background.
 */

export type PhiMaintenanceOutcome = {
  /** What it dealt with. Zero is the ordinary answer and is not a failure. */
  cleared: number;
  detail: string;
};

export type PhiMaintenanceStepOptions = {
  dryRun?: boolean;
  /** The scheduler's abort signal; the CLI has none. */
  signal?: AbortSignal;
};

/** Rows removed per statement, and statements per table per run: 50 000 rows, then the next run goes on. */
const PHI_MAINTENANCE_BATCH_ROWS = 1000;
const PHI_MAINTENANCE_MAX_BATCHES = 50;

/**
 * The users:v1 access log past each Site's retention (`sites.users_access_log_days`, 90 days unless the
 * operator set another with `phis site set --users-access-log-days`), oldest first and in batches.
 */
export async function forgetExpiredPhisUsersAccessLog(
  pool: Pool,
  { dryRun = false, signal }: PhiMaintenanceStepOptions = {},
): Promise<PhiMaintenanceOutcome> {
  const expired = `l.created_at < NOW() - make_interval(days => s.users_access_log_days)`;
  if (dryRun) {
    const { rows } = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM phis.users_access_log l
         JOIN phis.sites s ON s.id = l.site_id
        WHERE ${expired}`,
    );
    const count = Number(rows[0]?.count ?? "0");
    return { cleared: 0, detail: `Would forget ${count} access log entr${count === 1 ? "y" : "ies"} past their Site's retention.` };
  }
  let cleared = 0;
  let more = false;
  for (let batch = 0; batch < PHI_MAINTENANCE_MAX_BATCHES; batch += 1) {
    if (signal?.aborted) break;
    const { rowCount } = await pool.query(
      `DELETE FROM phis.users_access_log
        WHERE id IN (
          SELECT l.id FROM phis.users_access_log l
            JOIN phis.sites s ON s.id = l.site_id
           WHERE ${expired}
           ORDER BY l.id
           LIMIT $1::int
             FOR UPDATE OF l SKIP LOCKED)`,
      [PHI_MAINTENANCE_BATCH_ROWS],
    );
    const removed = rowCount ?? 0;
    cleared += removed;
    if (removed < PHI_MAINTENANCE_BATCH_ROWS) break;
    if (batch === PHI_MAINTENANCE_MAX_BATCHES - 1) more = true;
  }
  return {
    cleared,
    detail: cleared === 0
      ? "Nothing past its Site's retention."
      : `${cleared} access log entr${cleared === 1 ? "y" : "ies"}${more ? "; more may be due, run again" : ""}.`,
  };
}

/**
 * The access records (`phis.access_records`) past their source's retention (`access_sources.retention_days`, 7
 * days unless the Site's admin set another), the batch ids of the same age, and the visitor salts of days before
 * yesterday. Oldest first, in batches. The salt is what makes a visitor key unlinkable across days, so it goes as
 * soon as no record that can still be ingested needs it.
 */
export async function pruneExpiredPhisAccessRecords(
  pool: Pool,
  { dryRun = false, signal }: PhiMaintenanceStepOptions = {},
): Promise<PhiMaintenanceOutcome> {
  const saltsOld = `day < ((NOW() AT TIME ZONE 'UTC')::date - 1)`;
  if (dryRun) {
    const { rows } = await pool.query<{ records: string; batches: string; salts: string }>(
      `SELECT (SELECT COUNT(*) FROM phis.access_records r JOIN phis.access_sources s ON s.id = r.source_id
                WHERE r.received_at < NOW() - make_interval(days => s.retention_days))::text AS records,
              (SELECT COUNT(*) FROM phis.access_batches b JOIN phis.access_sources s ON s.id = b.source_id
                WHERE b.received_at < NOW() - make_interval(days => s.retention_days))::text AS batches,
              (SELECT COUNT(*) FROM phis.access_visitor_salts WHERE ${saltsOld})::text AS salts`,
    );
    const row = rows[0];
    return {
      cleared: 0,
      detail: `Would forget ${row?.records ?? "0"} access record(s), ${row?.batches ?? "0"} batch id(s) and ${row?.salts ?? "0"} visitor salt(s).`,
    };
  }
  let records = 0;
  let batches = 0;
  let more = false;
  for (let batch = 0; batch < PHI_MAINTENANCE_MAX_BATCHES; batch += 1) {
    if (signal?.aborted) break;
    const { rowCount } = await pool.query(
      `DELETE FROM phis.access_records
        WHERE id IN (
          SELECT r.id FROM phis.access_records r
            JOIN phis.access_sources s ON s.id = r.source_id
           WHERE r.received_at < NOW() - make_interval(days => s.retention_days)
           ORDER BY r.id
           LIMIT $1::int
             FOR UPDATE OF r SKIP LOCKED)`,
      [PHI_MAINTENANCE_BATCH_ROWS],
    );
    const removed = rowCount ?? 0;
    records += removed;
    if (removed < PHI_MAINTENANCE_BATCH_ROWS) break;
    if (batch === PHI_MAINTENANCE_MAX_BATCHES - 1) more = true;
  }
  for (let batch = 0; batch < PHI_MAINTENANCE_MAX_BATCHES; batch += 1) {
    if (signal?.aborted) break;
    const { rowCount } = await pool.query(
      `DELETE FROM phis.access_batches
        WHERE (source_id, batch_id) IN (
          SELECT b.source_id, b.batch_id FROM phis.access_batches b
            JOIN phis.access_sources s ON s.id = b.source_id
           WHERE b.received_at < NOW() - make_interval(days => s.retention_days)
           LIMIT $1::int
             FOR UPDATE OF b SKIP LOCKED)`,
      [PHI_MAINTENANCE_BATCH_ROWS],
    );
    const removed = rowCount ?? 0;
    batches += removed;
    if (removed < PHI_MAINTENANCE_BATCH_ROWS) break;
    if (batch === PHI_MAINTENANCE_MAX_BATCHES - 1) more = true;
  }
  const { rowCount: salts } = await pool.query(`DELETE FROM phis.access_visitor_salts WHERE ${saltsOld}`);
  const cleared = records + batches + (salts ?? 0);
  return {
    cleared,
    detail: cleared === 0
      ? "Nothing past its retention."
      : `${records} access record(s), ${batches} batch id(s), ${salts ?? 0} visitor salt(s)${more ? "; more may be due, run again" : ""}.`,
  };
}

/**
 * Reservations of uploads that were never completed, across every Space.
 *
 * The request path already releases these for the Space it is reserving against, and the reader already
 * discounts an expired reservation, so nothing is blocked by one lying around -- which is exactly why
 * this is a step of its own and not part of a request. What it repairs is the figure, for a Space nobody
 * has uploaded into since.
 *
 * An expired session is dead whoever was holding it: the expiry has passed, so there is no transfer in
 * flight it could belong to, and any instance may remove one. Its row is the only record of where the staged
 * object lies, so the key is noted in `media_discarded_objects`, which the Site's next deletion drains.
 */
export async function releaseExpiredPhisUploadSessions(
  pool: Pool,
  { dryRun = false, signal }: PhiMaintenanceStepOptions = {},
): Promise<PhiMaintenanceOutcome> {
  if (dryRun) {
    const { rows } = await pool.query<{ count: string; bytes: string }>(
      `SELECT COUNT(*)::text AS count, COALESCE(SUM(size_bytes), 0)::text AS bytes
         FROM phis.media_upload_sessions WHERE expires_at < NOW()`,
    );
    const count = Number(rows[0]?.count ?? 0);
    return { cleared: count, detail: `${count} session(s) holding ${rows[0]?.bytes ?? 0} bytes.` };
  }
  /*
   * One statement per batch, and in it the sessions and the Space's figure together, so a concurrent
   * reservation can never observe the rows gone and their bytes still counted. Grouped first because
   * `reserved_bytes` is per Space and the sessions are not. `SKIP LOCKED` so two runs at once take
   * different rows instead of waiting on each other.
   */
  let sessions = 0;
  let bytes = 0;
  const spaces = new Set<number>();
  let more = false;
  for (let batch = 0; batch < PHI_MAINTENANCE_MAX_BATCHES; batch += 1) {
    if (signal?.aborted) break;
    const { rows } = await pool.query<{ space_id: number; bytes: string; sessions: number }>(
      `WITH expired AS (
         DELETE FROM phis.media_upload_sessions
          WHERE token IN (
            SELECT token FROM phis.media_upload_sessions
             WHERE expires_at < NOW()
             ORDER BY expires_at
             LIMIT $1::int
               FOR UPDATE SKIP LOCKED)
          RETURNING site_id, space_id, size_bytes, storage_profile_id, staging_storage_key
       ), noted AS (
         -- A key an Asset still names is that Asset's file, not a leftover.
         INSERT INTO phis.media_discarded_objects (site_id, storage_profile_id, storage_key)
         SELECT DISTINCT e.site_id, e.storage_profile_id, e.staging_storage_key FROM expired e
          WHERE e.staging_storage_key IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM phis.media_assets kept
             WHERE kept.storage_profile_id = e.storage_profile_id AND kept.storage_key = e.staging_storage_key
          )
         ON CONFLICT (storage_profile_id, storage_key) DO UPDATE SET discarded_at = NOW()
       ), per_space AS (
         SELECT space_id, SUM(size_bytes)::bigint AS bytes, COUNT(*)::int AS sessions
           FROM expired GROUP BY space_id
       ), released AS (
         UPDATE phis.media_spaces s
            SET reserved_bytes = GREATEST(0, s.reserved_bytes - p.bytes), updated_at = NOW()
           FROM per_space p WHERE s.id = p.space_id
         RETURNING s.id
       )
       SELECT space_id, bytes::text, sessions FROM per_space`,
      [PHI_MAINTENANCE_BATCH_ROWS],
    );
    let removed = 0;
    for (const row of rows) {
      removed += row.sessions;
      bytes += Number(row.bytes);
      spaces.add(row.space_id);
    }
    sessions += removed;
    if (removed < PHI_MAINTENANCE_BATCH_ROWS) break;
    if (batch === PHI_MAINTENANCE_MAX_BATCHES - 1) more = true;
  }
  return {
    cleared: sessions,
    detail: sessions === 0
      ? "Nothing had run out."
      : `${sessions} session(s) across ${spaces.size} Space(s), giving back ${bytes} bytes${
        more ? "; more may be due, run again" : ""
      }.`,
  };
}

/**
 * Files in an Add-on's Space that no row of that Add-on names any more.
 *
 * They arise because the cascade only runs one way: removing an Add-on's parent row takes the rows
 * linking its files, and a Media Asset is not the Add-on's to cascade. Nothing is waiting for these
 * either -- they cost space and no request needs them gone.
 *
 * The rows go and each object is written down in `media_discarded_objects`. Reaching a store means
 * building a Provider, which this module cannot do: the server's job passes `drain`, and what is not
 * drained (`phis maintain`, or a store that refused) stays on the list for the next deletion on the Site.
 *
 * Bounded by the number of Add-on Spaces, one pass each; the loop stops between two Spaces when the
 * signal says so.
 */
export async function collectOrphanedPhisAddonAssets(
  pool: Pool,
  { dryRun = false, signal, drain }: PhiMaintenanceStepOptions & {
    drain?: (input: { siteId: number; siteKey: string; objects: PhiDiscardedMediaObject[] }) => Promise<unknown>;
  } = {},
): Promise<PhiMaintenanceOutcome> {
  const { rows: spaces } = await pool.query<{
    site_id: number; site_key: string; addon_id: string;
  }>(
    `SELECT sp.site_id, s.key AS site_key, sp.addon_id
       FROM phis.media_spaces sp
       JOIN phis.sites s ON s.id = sp.site_id
      WHERE sp.kind = $1 AND sp.addon_id IS NOT NULL
      ORDER BY s.key, sp.addon_id`,
    [PhisMediaSpaceKind.Addon],
  );
  if (dryRun) {
    // Counting would mean running the same join for its answer, which is the work itself. What is
    // cheap and honest is saying where it would look.
    return {
      cleared: 0,
      detail: `Would examine ${spaces.length} Add-on Space(s).`,
    };
  }
  let cleared = 0;
  let noted = 0;
  for (const space of spaces) {
    if (signal?.aborted) break;
    const result = await sweepPhisAddonAssets(pool, {
      addonId: space.addon_id, siteId: space.site_id, siteKey: space.site_key,
    });
    cleared += result.orphaned;
    noted += result.objects.length;
    // Also without objects of this pass: the call takes some older notes of the Site along.
    await drain?.({ siteId: space.site_id, siteKey: space.site_key, objects: result.objects });
  }
  return {
    cleared,
    detail: cleared === 0
      ? `Nothing unreferenced across ${spaces.length} Add-on Space(s).`
      : `${cleared} file(s) across ${spaces.length} Add-on Space(s). ` +
        `${noted} object(s) are noted for the server to remove.`,
  };
}

/**
 * The record of webhook deliveries that no sender will retry any more.
 *
 * Core writes one row per signed delivery so a retry is recognised as one rather than becoming a second
 * message in somebody's thread. A sender gives up after days; the row is worth nothing after that, and
 * keeping it costs a row per delivery forever.
 *
 * The window is deliberately far past any sender's: the cost of holding one too long is a row, and the
 * cost of dropping one too early is a duplicate that will look like the Add-on's fault.
 */
export const PHI_HOOK_DELIVERY_RETENTION_DAYS = 30;

export async function forgetSettledPhisHookDeliveries(
  pool: Pool,
  { dryRun = false, signal }: PhiMaintenanceStepOptions = {},
): Promise<PhiMaintenanceOutcome> {
  if (dryRun) {
    const { rows } = await pool.query<{ count: string }>(
      `SELECT ((SELECT COUNT(*) FROM phis.addon_hook_deliveries
                 WHERE received_at < NOW() - make_interval(days => $1::int))
             + (SELECT COUNT(*) FROM phis.addon_hook_delivery_attempts
                 WHERE received_at < NOW() - make_interval(days => $1::int)
                   AND (lease_until IS NULL OR lease_until < NOW())))::text AS count`,
      [PHI_HOOK_DELIVERY_RETENTION_DAYS],
    );
    const count = Number(rows[0]?.count ?? "0");
    return {
      cleared: 0,
      detail: `Would forget ${count} delivery record(s) older than ${PHI_HOOK_DELIVERY_RETENTION_DAYS} day(s).`,
    };
  }
  const key = "addon_id, delivery_id";
  let cleared = 0;
  let more = false;
  /*
   * Both kinds of claim, by the time of the first: a hook without `deliveryRetry` in
   * `addon_hook_deliveries`, one with it in `addon_hook_delivery_attempts` -- there never an attempt that
   * still holds its lease.
   */
  const tables = [
    { table: "phis.addon_hook_deliveries", held: "" },
    { table: "phis.addon_hook_delivery_attempts", held: "AND (lease_until IS NULL OR lease_until < NOW())" },
  ];
  for (const { table, held } of tables) {
    for (let batch = 0; batch < PHI_MAINTENANCE_MAX_BATCHES; batch += 1) {
      if (signal?.aborted) break;
      const { rowCount } = await pool.query(
        `DELETE FROM ${table}
          WHERE (${key}) IN (
            SELECT ${key} FROM ${table}
             WHERE received_at < NOW() - make_interval(days => $1::int) ${held}
             ORDER BY received_at
             LIMIT $2::int
               FOR UPDATE SKIP LOCKED)`,
        [PHI_HOOK_DELIVERY_RETENTION_DAYS, PHI_MAINTENANCE_BATCH_ROWS],
      );
      const removed = rowCount ?? 0;
      cleared += removed;
      if (removed < PHI_MAINTENANCE_BATCH_ROWS) break;
      if (batch === PHI_MAINTENANCE_MAX_BATCHES - 1) more = true;
    }
  }
  return {
    cleared,
    detail: cleared === 0
      ? `Nothing older than ${PHI_HOOK_DELIVERY_RETENTION_DAYS} day(s).`
      : `${cleared} delivery record(s)${more ? "; more may be due, run again" : ""}.`,
  };
}

/**
 * Resolved tickets whose requester stayed silent for the whole window, written down as closed.
 *
 * Nothing waits for this. Every read already shows such a ticket as closed, and every write that locks
 * one records the close before it acts (`src/db/support-requester-window.mts`), so a Site whose operator
 * never runs it loses nothing. What it repairs is the stored row of a ticket nobody touches again, so
 * that the column means what it says to anything reading the table directly.
 *
 * The window is the ticket type's, else the Site's. A Site at `0` has switched automatic closing off for
 * every type at once, and a type at `0` waits for a Supporter. A ticket nobody asked for -- opened by
 * Staff or an integration with no requester -- has nobody to wait for and is closed by a Supporter.
 *
 * Bounded at 500 tickets a run, oldest resolution first, and `SKIP LOCKED`, so two runs at once close
 * each ticket once and a ticket somebody is answering right now is left to the next run.
 */
export async function closePhisSupportTicketsPastRequesterWindow(
  pool: Pool,
  { dryRun = false }: PhiMaintenanceStepOptions = {},
): Promise<PhiMaintenanceOutcome> {
  // The stored status narrows it to resolved tickets; the shared expression decides which are due.
  const due = `
    SELECT ticket.id
      FROM phis.support_tickets ticket
     WHERE ticket.status = ${PhisSupportTicketStatus.Resolved}
       AND ${supportTicketWindowPassedSql("ticket")}
     ORDER BY ticket.resolved_at ASC
     LIMIT 500`;
  if (dryRun) {
    const { rows } = await pool.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM (${due}) due`);
    const count = rows[0]?.count ?? 0;
    return { cleared: count, detail: `${count} ticket(s) past their requester window.` };
  }
  const { rows } = await pool.query<{ count: number }>(
    `WITH due AS (${due} FOR UPDATE OF ticket SKIP LOCKED),
     closed AS (
       UPDATE phis.support_tickets ticket
          SET status = ${PhisSupportTicketStatus.Closed}, closed_at = ${supportTicketWindowEndSql("ticket")},
              updated_by_user_id = NULL, updated_at = NOW()
         FROM due
        WHERE ticket.id = due.id
       RETURNING ticket.id
     ),
     recorded AS (
       INSERT INTO phis.support_ticket_events (ticket_id, event_type, payload, created_by_user_id)
       SELECT id, ${SUPPORT_TICKET_EVENT_CLOSED},
              jsonb_build_object('fromStatus', ${PhisSupportTicketStatus.Resolved},
                                 'toStatus', ${PhisSupportTicketStatus.Closed},
                                 'reason', 'requester_window'),
              NULL
         FROM closed
     )
     SELECT COUNT(*)::int AS count FROM closed`,
  );
  const count = rows[0]?.count ?? 0;
  return {
    cleared: count,
    detail: count === 0
      ? "No resolved ticket was past its window."
      : `${count} ticket(s) closed${count === 500 ? "; more may be due, run again" : ""}.`,
  };
}

/**
 * Addresses nothing needs any more (`addresses.prune`; privacy design 2026-12-14, E4 and E4b): a `Removed`
 * one -- the person took it off their account, or the person was removed from the Site -- and a guest's
 * that is older than 30 days, once neither a billing document within its retention nor an Add-on's share
 * names it. A `Removed` address therefore lives exactly as long as the longest-kept document that points
 * at it, and a share holds it until the Add-on ends the share. Add-ons keep their own copy of an address a
 * record needs (an order's, an invoice's `content.buyer`).
 *
 * One statement, at most 1000 addresses a run, `SKIP LOCKED`; the next day's run takes the rest.
 */
export async function prunePhisSiteAddresses(
  pool: Pool,
  { dryRun = false }: PhiMaintenanceStepOptions = {},
): Promise<PhiMaintenanceOutcome> {
  const due = `
    SELECT a.id
      FROM phis.site_addresses a
     WHERE ((a.flags & ${PhisSiteAddressFlags.Removed}) <> 0
            OR (a.user_id IS NULL AND a.created_at < NOW() - INTERVAL '30 days'))
       AND NOT EXISTS (SELECT 1 FROM phis.billing_documents d WHERE d.buyer_address_id = a.id AND d.retain_until > NOW())
       AND NOT EXISTS (SELECT 1 FROM phis.addon_address_shares share WHERE share.address_id = a.id)
     ORDER BY a.id
     LIMIT ${PHI_MAINTENANCE_BATCH_ROWS}`;
  if (dryRun) {
    const { rows } = await pool.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM (${due}) due`);
    const count = rows[0]?.count ?? 0;
    return { cleared: 0, detail: `Would delete ${count} address(es) nothing names any more.` };
  }
  const { rowCount } = await pool.query(
    `DELETE FROM phis.site_addresses WHERE id IN (${due} FOR UPDATE OF a SKIP LOCKED)`,
  );
  const count = rowCount ?? 0;
  return {
    cleared: count,
    detail: count === 0
      ? "No address was due."
      : `${count} address(es) deleted${count === PHI_MAINTENANCE_BATCH_ROWS ? "; more may be due, run again" : ""}.`,
  };
}

/**
 * How long a settled row of the three queues stays, counted from the moment it settled.
 *
 * Only a row that reached an end state is ever a candidate; what is still owed stays however old it is.
 * The end states are the ones the writers set themselves: `notification_outbox.sent_at`,
 * `payment_notification_receipts.processed` with `processed_at`, and `addon_event_outbox.delivered_at`,
 * and a mail given up after its attempts ran out: unsent, not dropped, at `PHI_NOTIFICATION_MAX_ATTEMPTS`,
 * counted from `next_attempt_at`, which its last claim set (within half an hour of the last attempt) and
 * nothing moves after. `notifications-undeliverable` counts those of the last day, far inside the window. A
 * mail dropped unsent (`flags & 2`) is settled too and counted the same way, so no outbox row holds its
 * recipient's address longer than the window. An event that keeps failing is not in that list and is left for
 * an operator to look at.
 *
 * What an old row still does is remember a key: a `dedupeKey` of the same Site, or a Provider's delivery
 * id, is only recognised while its row exists. A sender retries for days, and a job repeats within
 * minutes; the windows are far past both.
 */
const PHI_NOTIFICATION_SENT_RETENTION_DAYS = 90;
const PHI_NOTIFICATION_GIVEN_UP_RETENTION_DAYS = 90;
const PHI_NOTIFICATION_DROPPED_RETENTION_DAYS = 90;
const PHI_PAYMENT_RECEIPT_RETENTION_DAYS = 90;
const PHI_ADDON_EVENT_DELIVERED_RETENTION_DAYS = 30;

type PhiRetentionTarget = {
  table: string;
  /** How the report names the rows where one table has two targets; the table otherwise. */
  label?: string;
  days: number;
  /** The key columns, so a batch can name its rows. */
  key: string;
  /** The rows that are settled and past the window, with `$1` as the window in days. */
  expired: string;
  order: string;
};

/** How long a minted address of a Private CDN file is kept on record (`site_cdn_grants`): 13 months. */
export const PHI_CDN_GRANT_RETENTION_DAYS = 396;

const PHI_RETENTION_TARGETS: readonly PhiRetentionTarget[] = [
  {
    table: "notification_outbox",
    days: PHI_NOTIFICATION_SENT_RETENTION_DAYS,
    key: "id",
    expired: "sent_at IS NOT NULL AND sent_at < NOW() - make_interval(days => $1::int)",
    order: "sent_at",
  },
  {
    // The pending index (`notification_outbox_pending_idx`) holds every unsent row that is not dropped.
    table: "notification_outbox",
    label: "notification_outbox given up",
    days: PHI_NOTIFICATION_GIVEN_UP_RETENTION_DAYS,
    key: "id",
    expired: `sent_at IS NULL AND (flags & ${PHI_NOTIFICATION_FLAG_DROPPED}) = 0 AND attempts >= ${PHI_NOTIFICATION_MAX_ATTEMPTS} `
      + "AND next_attempt_at < NOW() - make_interval(days => $1::int)",
    order: "next_attempt_at",
  },
  {
    // Dropped unsent: it holds its recipient like any other mail, so it leaves after the same time. A row is
    // dropped by the attempt that claimed it, and that claim set `next_attempt_at` half an hour ahead at most.
    table: "notification_outbox",
    label: "notification_outbox dropped",
    days: PHI_NOTIFICATION_DROPPED_RETENTION_DAYS,
    key: "id",
    expired: `sent_at IS NULL AND (flags & ${PHI_NOTIFICATION_FLAG_DROPPED}) <> 0 `
      + "AND next_attempt_at < NOW() - make_interval(days => $1::int)",
    order: "next_attempt_at",
  },
  {
    table: "payment_notification_receipts",
    days: PHI_PAYMENT_RECEIPT_RETENTION_DAYS,
    key: "site_id, profile_key, delivery_id",
    expired: "processed AND processed_at IS NOT NULL AND processed_at < NOW() - make_interval(days => $1::int)",
    order: "processed_at",
  },
  {
    table: "addon_event_outbox",
    days: PHI_ADDON_EVENT_DELIVERED_RETENTION_DAYS,
    key: "id",
    expired: "delivered_at IS NOT NULL AND delivered_at < NOW() - make_interval(days => $1::int)",
    order: "delivered_at",
  },
  {
    // Core's record of minted addresses for Private CDN files: a year of statistics and a month to compare.
    table: "site_cdn_grants",
    days: PHI_CDN_GRANT_RETENTION_DAYS,
    key: "id",
    expired: "minted_at < NOW() - make_interval(days => $1::int)",
    order: "minted_at",
  },
];

/**
 * A resolved notice past the operator's window (`notices.resolvedRetentionDays`, 180 days unless set),
 * counted from `resolved_at`. The thread is deleted and takes its `thread_notices` row, messages, reads and
 * participants with it (ON DELETE CASCADE); files attached to a reply stay in their owner's Space. An open
 * notice is never a candidate, however old: only its sender clears it.
 */
function resolvedNoticeTarget(days: number): PhiRetentionTarget & { from: string } {
  return {
    table: "thread_notices",
    from: "threads",
    days,
    key: "thread_id",
    expired: `(flags & ${PhisNoticeFlag.Resolved}) <> 0 AND resolved_at IS NOT NULL `
      + "AND resolved_at < NOW() - make_interval(days => $1::int)",
    order: "resolved_at",
  };
}

export async function forgetSettledPhisQueueRows(
  pool: Pool,
  { dryRun = false, signal, resolvedNoticeRetentionDays }: PhiMaintenanceStepOptions & {
    /** `readPhiNoticeResolvedRetentionDays` of the configuration the caller runs with. */
    resolvedNoticeRetentionDays: number;
  },
): Promise<PhiMaintenanceOutcome> {
  const parts: string[] = [];
  let total = 0;
  let more = false;
  const targets: readonly (PhiRetentionTarget & { from?: string })[] = [
    ...PHI_RETENTION_TARGETS,
    resolvedNoticeTarget(resolvedNoticeRetentionDays),
  ];
  for (const target of targets) {
    let count = 0;
    if (dryRun) {
      const { rows } = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM phis.${target.table} WHERE ${target.expired}`,
        [target.days],
      );
      count = Number(rows[0]?.count ?? "0");
    } else {
      // `SKIP LOCKED` so two runs at once take different rows instead of waiting on each other -- and a
      // notice a raise holds (it reopens it) is left for the next run. A notice goes with its thread.
      const statement = target.from
        ? `DELETE FROM phis.${target.from}
            WHERE id IN (
              SELECT ${target.key} FROM phis.${target.table}
               WHERE ${target.expired}
               ORDER BY ${target.order}
               LIMIT $2::int
                 FOR UPDATE SKIP LOCKED)`
        : `DELETE FROM phis.${target.table}
        WHERE (${target.key}) IN (
          SELECT ${target.key} FROM phis.${target.table}
           WHERE ${target.expired}
           ORDER BY ${target.order}
           LIMIT $2::int
             FOR UPDATE SKIP LOCKED)`;
      for (let batch = 0; batch < PHI_MAINTENANCE_MAX_BATCHES; batch += 1) {
        if (signal?.aborted) break;
        const { rowCount } = await pool.query(statement, [target.days, PHI_MAINTENANCE_BATCH_ROWS]);
        const removed = rowCount ?? 0;
        count += removed;
        if (removed < PHI_MAINTENANCE_BATCH_ROWS) break;
        if (batch === PHI_MAINTENANCE_MAX_BATCHES - 1) more = true;
      }
    }
    total += count;
    parts.push(`${target.label ?? target.table} ${count} (older than ${target.days} day(s))`);
  }
  return {
    cleared: total,
    detail: `${dryRun ? "Would forget" : "Forgot"} ${parts.join(", ")}${more ? "; more may be due, run again" : ""}.`,
  };
}

/** How long a finished group invitation is kept. */
const PHI_FINISHED_INVITATION_DAYS = 30;

/**
 * Deletes finished group invitations (`group-invitations.prune`): joined, approved, declined and revoked ones
 * 30 days after that was written, sent ones 30 days after they expired. A request that waits for a decision is
 * not finished. They hold addresses of people who may never have had anything to do with the Site.
 */
export async function forgetFinishedPhisGroupInvitations(
  pool: Pool,
  { dryRun = false, signal }: PhiMaintenanceStepOptions = {},
): Promise<PhiMaintenanceOutcome> {
  // `state` 1 sent, 2 joined, 3 requested, 4 approved, 5 declined, 6 revoked.
  const finished = `((i.state IN (2, 4, 5, 6) AND i.updated_at < NOW() - make_interval(days => ${PHI_FINISHED_INVITATION_DAYS}))
    OR (i.state = 1 AND i.expires_at < NOW() - make_interval(days => ${PHI_FINISHED_INVITATION_DAYS})))`;
  if (dryRun) {
    const { rows } = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM phis.site_group_invitations i WHERE ${finished}`,
    );
    return { cleared: 0, detail: `Would delete ${rows[0]?.count ?? 0} finished group invitation(s).` };
  }
  let cleared = 0;
  let more = false;
  for (let batch = 0; batch < PHI_MAINTENANCE_MAX_BATCHES; batch += 1) {
    if (signal?.aborted) break;
    const { rowCount } = await pool.query(
      `DELETE FROM phis.site_group_invitations
        WHERE id IN (
          SELECT i.id FROM phis.site_group_invitations i
           WHERE ${finished}
           ORDER BY i.id
           LIMIT ${PHI_MAINTENANCE_BATCH_ROWS}
             FOR UPDATE SKIP LOCKED
        )`,
    );
    cleared += rowCount ?? 0;
    more = (rowCount ?? 0) === PHI_MAINTENANCE_BATCH_ROWS;
    if (!more) break;
  }
  return {
    cleared,
    detail: cleared === 0
      ? "No finished group invitation was due."
      : `Deleted ${cleared} finished group invitation(s)${more ? "; more are due" : ""}.`,
  };
}
