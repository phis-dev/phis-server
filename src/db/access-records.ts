import "server-only";

import { randomBytes } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import {
  PHIS_ACCESS_RETENTION_DEFAULT_DAYS,
  PHI_ACCESS_SEND_INTERVAL_DEFAULT_SECONDS,
  PHIS_ACCESS_MODULE_ID,
  PHIS_ACCESS_READ_MAX_RECORDS,
  PhisAccessFieldBit,
  PhisAccessReadFlag,
  PhisAccessSourceKind,
  type PhisAccessAgentKindValue,
  type PhisAccessDeviceValue,
  type PhisAccessRecord,
  type PhisAccessSourceInfo,
  type PhisAccessSourceKindValue,
} from "@phis/contracts/access-log";
import type { PhisClientPlatform } from "@phis/contracts/addon";

import { getPool, withTransaction } from "@/lib/db";
import { decodePhisAccessCursor, encodePhisAccessCursor } from "@/lib/access-records/cursor";
import type { PhisAccessNormalized } from "@/lib/access-records/normalize";

type DbQueryable = Pick<PoolClient, "query">;

/**
 * Access records (DB.md, `phis.access_sources`, `phis.access_records`): the Site's recording state, the
 * ingest of a batch, the gap-free read and the settings the Site's admin page edits.
 */

export type PhisAccessSettings = {
  sendIntervalSeconds: number;
  retentionDays: number;
  burstAddressPerMinute: number;
  burstPrefixPerMinute: number;
};

export type PhisAccessSiteState = {
  siteId: number;
  hostname: string;
  /** The Site's own source row (`kind` 1), or null while none was written. */
  sourceId: number | null;
  /** The access Module is in the published Module selection of some Area. */
  moduleActive: boolean;
  /** Some installed, running Add-on that states `accessLog` holds a grant on the Site. */
  hasGrant: boolean;
  /** The union of the optional fields those grants name and their manifests still ask for (`PhisAccessFieldBit`). */
  grantFields: number;
  settings: PhisAccessSettings;
};

/**
 * The Add-ons whose grants count on a Site: installed, running there, still stating `accessLog` in their
 * manifest. `addonIds[i]` asks for the optional fields `asked[i]` (`PhisAccessFieldBit`). Decided by the
 * caller (`src/lib/site-access-log.ts`), because the manifest and the Add-on's state are not in this schema.
 */
export type PhisAccessLogReaders = { addonIds: readonly string[]; asked: readonly number[] };

export const PHIS_ACCESS_DEFAULT_BURST_ADDRESS_PER_MINUTE = 120;
export const PHIS_ACCESS_DEFAULT_BURST_PREFIX_PER_MINUTE = 600;

/**
 * Whether the Site records, and how. Recording is on while the Module is published in some Area *and* some
 * Add-on holds a grant: no consumer, no collection. One statement, as the Site asks it with every config
 * refresh.
 */
export async function readPhisAccessSiteState(
  db: DbQueryable,
  siteId: number,
  readers: PhisAccessLogReaders,
): Promise<PhisAccessSiteState | null> {
  const { rows } = await db.query<{
    hostname: string;
    source_id: number | null;
    send_interval_seconds: number | null;
    retention_days: number | null;
    burst_address_per_minute: number | null;
    burst_prefix_per_minute: number | null;
    module_active: boolean;
    has_grant: boolean;
    grant_fields: number;
  }>(
    `SELECT sites.hostname,
            src.id AS source_id,
            src.send_interval_seconds,
            src.retention_days,
            src.burst_address_per_minute,
            src.burst_prefix_per_minute,
            EXISTS (
              SELECT 1
              FROM phis.site_area_scopes scope
              JOIN phis.site_area_revisions revision ON revision.id = scope.published_modules_revision_id
              WHERE scope.site_id = sites.id
                AND jsonb_typeof(revision.tree_json #> '{preset,config,modules,runtimeModules}') = 'array'
                AND (revision.tree_json #> '{preset,config,modules,runtimeModules}') ? $2
            ) AS module_active,
            EXISTS (
              SELECT 1 FROM phis.addon_access_log_grants grant_row
              JOIN unnest($3::text[]) AS reader(addon_id) ON reader.addon_id = grant_row.addon_id
              WHERE grant_row.site_id = sites.id
            ) AS has_grant,
            -- A grant counts as far as its Add-on still asks: the intersection with the manifest's fields.
            COALESCE((SELECT bit_or(grant_row.fields & reader.asked)::int FROM phis.addon_access_log_grants grant_row
                       JOIN unnest($3::text[], $4::int[]) AS reader(addon_id, asked) ON reader.addon_id = grant_row.addon_id
                       WHERE grant_row.site_id = sites.id), 0) AS grant_fields
     FROM phis.sites sites
     LEFT JOIN phis.access_sources src ON src.site_id = sites.id AND src.kind = ${PhisAccessSourceKind.Site}
     WHERE sites.id = $1`,
    [siteId, PHIS_ACCESS_MODULE_ID, [...readers.addonIds], [...readers.asked]],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    siteId,
    hostname: row.hostname,
    sourceId: row.source_id,
    moduleActive: row.module_active,
    hasGrant: row.has_grant,
    grantFields: row.grant_fields,
    settings: {
      sendIntervalSeconds: row.send_interval_seconds ?? PHI_ACCESS_SEND_INTERVAL_DEFAULT_SECONDS,
      retentionDays: row.retention_days ?? PHIS_ACCESS_RETENTION_DEFAULT_DAYS,
      burstAddressPerMinute: row.burst_address_per_minute ?? PHIS_ACCESS_DEFAULT_BURST_ADDRESS_PER_MINUTE,
      burstPrefixPerMinute: row.burst_prefix_per_minute ?? PHIS_ACCESS_DEFAULT_BURST_PREFIX_PER_MINUTE,
    },
  };
}

/** Whether the Site should emit: the Module is active and some Add-on holds a grant. */
export function isPhisAccessRecording(state: Pick<PhisAccessSiteState, "moduleActive" | "hasGrant">) {
  return state.moduleActive && state.hasGrant;
}

/** Whether the source stored this batch before. Asked ahead of the burst count, so a repeat counts nothing. */
export async function hasPhisAccessBatch(db: DbQueryable, sourceId: number, batchId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM phis.access_batches WHERE source_id = $1 AND batch_id = $2::uuid`,
    [sourceId, batchId],
  );
  return (rowCount ?? 0) > 0;
}

/** The Site's own source row, written on first need. */
export async function ensurePhisAccessSiteSource(db: DbQueryable, siteId: number): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO phis.access_sources (site_id, kind, label)
     VALUES ($1, ${PhisAccessSourceKind.Site}, 'site')
     ON CONFLICT (site_id) WHERE kind = 1 DO UPDATE SET label = phis.access_sources.label
     RETURNING id`,
    [siteId],
  );
  return rows[0]!.id;
}

export type PhisAccessSettingsPatch = Partial<PhisAccessSettings>;

/** Writes the settings the Site's admin page edits; absent keys stay. */
export async function writePhisAccessSettings(db: DbQueryable, siteId: number, patch: PhisAccessSettingsPatch): Promise<void> {
  const sourceId = await ensurePhisAccessSiteSource(db, siteId);
  await db.query(
    `UPDATE phis.access_sources
     SET send_interval_seconds = COALESCE($2::smallint, send_interval_seconds),
         retention_days = COALESCE($3::smallint, retention_days),
         burst_address_per_minute = COALESCE($4::int, burst_address_per_minute),
         burst_prefix_per_minute = COALESCE($5::int, burst_prefix_per_minute),
         updated_at = NOW()
     WHERE id = $1`,
    [sourceId, patch.sendIntervalSeconds ?? null, patch.retentionDays ?? null, patch.burstAddressPerMinute ?? null, patch.burstPrefixPerMinute ?? null],
  );
}

const saltCache = new Map<string, Buffer>();

/**
 * The salts of the UTC days named (`YYYY-MM-DD`), written on first need: 32 random bytes shared by every
 * instance through the table, never derived from anything persistent.
 */
export async function readPhisAccessVisitorSalts(db: DbQueryable, days: readonly string[]): Promise<Map<string, Buffer>> {
  const salts = new Map<string, Buffer>();
  const missing: string[] = [];
  for (const day of new Set(days)) {
    const cached = saltCache.get(day);
    if (cached) salts.set(day, cached);
    else missing.push(day);
  }
  for (const day of missing) {
    await db.query(
      `INSERT INTO phis.access_visitor_salts (day, salt) VALUES ($1::date, $2) ON CONFLICT (day) DO NOTHING`,
      [day, randomBytes(32)],
    );
  }
  if (missing.length > 0) {
    const { rows } = await db.query<{ day: string; salt: Buffer }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, salt FROM phis.access_visitor_salts WHERE day = ANY($1::date[])`,
      [missing],
    );
    for (const row of rows) {
      salts.set(row.day, row.salt);
      saltCache.set(row.day, row.salt);
    }
    // The cache holds the days of a few batches; a long-running process forgets the old ones.
    if (saltCache.size > 8) {
      for (const day of [...saltCache.keys()].sort().slice(0, saltCache.size - 8)) saltCache.delete(day);
    }
  }
  return salts;
}

export type PhisAccessIngestInput = {
  siteId: number;
  sourceId: number;
  batchId: string;
  origin: string;
  dropped: number;
  rejected: number;
  foreign: number;
  records: readonly PhisAccessNormalized[];
};

/**
 * Stores one batch in one transaction: the batch id (a repeat is `duplicate` and changes nothing), every record
 * in one statement, and the source's counters. The address of a record never reaches this function.
 */
export async function ingestPhisAccessBatch(input: PhisAccessIngestInput): Promise<"accepted" | "duplicate"> {
  return withTransaction(async (client) => {
    const seen = await client.query(
      `INSERT INTO phis.access_batches (source_id, batch_id) VALUES ($1, $2::uuid) ON CONFLICT DO NOTHING`,
      [input.sourceId, input.batchId],
    );
    if ((seen.rowCount ?? 0) === 0) return "duplicate";
    if (input.records.length > 0) {
      const payload = input.records.map((record) => ({
        ts: record.ts,
        method: record.method,
        path: record.path,
        status: record.status,
        locale: record.locale,
        language: record.language,
        referrer_host: record.referrerHost,
        agent_kind: record.agentKind,
        browser: record.browser,
        browser_major: record.browserMajor,
        platform: record.platform,
        device: record.device,
        bot_name: record.botName,
        flags: record.flags,
        ip_prefix: record.ipPrefix,
        visitor_key: record.visitorKey,
        user_agent: record.userAgent,
      }));
      await client.query(
        `INSERT INTO phis.access_records
           (site_id, source_id, origin, ts, method, path, status, locale, language, referrer_host, agent_kind, browser,
            browser_major, platform, device, bot_name, flags, ip_prefix, visitor_key, user_agent)
         SELECT $1, $2, $3, to_timestamp(r.ts / 1000.0), r.method, r.path, r.status, r.locale, r.language, r.referrer_host,
                r.agent_kind, r.browser, r.browser_major, r.platform, r.device, r.bot_name, r.flags,
                r.ip_prefix::cidr, decode(r.visitor_key, 'hex'), r.user_agent
         FROM jsonb_to_recordset($4::jsonb) AS r(
           ts bigint, method text, path text, status int, locale text, language text, referrer_host text,
           agent_kind int, browser text, browser_major int, platform text, device int, bot_name text, flags int,
           ip_prefix text, visitor_key text, user_agent text)`,
        [input.siteId, input.sourceId, input.origin, JSON.stringify(payload)],
      );
    }
    await client.query(
      `UPDATE phis.access_sources
       SET accepted = accepted + $2::bigint,
           rejected = rejected + $3::bigint,
           foreign_hosts = foreign_hosts + $4::bigint,
           dropped = dropped + $5::bigint,
           last_at = NOW()
       WHERE id = $1`,
      [input.sourceId, input.records.length, input.rejected, input.foreign, input.dropped],
    );
    return "accepted";
  });
}

type RecordRow = {
  tx: string;
  id: string;
  source_id: number;
  kind: number;
  label: string;
  origin: string;
  ts: Date;
  method: string;
  path: string;
  status: number | null;
  bytes: string | null;
  duration_ms: number | null;
  locale: string | null;
  language: string | null;
  referrer_host: string | null;
  agent_kind: number;
  browser: string;
  browser_major: number | null;
  platform: string | null;
  device: number;
  bot_name: string | null;
  flags: number;
  ip_prefix: string | null;
  visitor_key: Buffer | null;
  user_agent: string | null;
};

function toRecord(row: RecordRow, fields: number): PhisAccessRecord {
  return {
    ts: row.ts.getTime(),
    source: { id: row.source_id, kind: row.kind as PhisAccessSourceKindValue, origin: row.origin },
    method: row.method,
    path: row.path,
    status: row.status,
    bytes: row.bytes === null ? null : Number(row.bytes),
    durationMs: row.duration_ms,
    locale: row.locale,
    language: row.language,
    referrerHost: row.referrer_host,
    agent: {
      kind: row.agent_kind as PhisAccessAgentKindValue,
      browser: row.browser,
      browserMajor: row.browser_major,
      platform: row.platform as PhisClientPlatform | null,
      device: row.device as PhisAccessDeviceValue,
      botName: row.bot_name,
    },
    flags: row.flags,
    ipPrefix: (fields & PhisAccessFieldBit.ipPrefix) !== 0 ? row.ip_prefix : null,
    visitorKey: (fields & PhisAccessFieldBit.visitorKey) !== 0 && row.visitor_key ? row.visitor_key.toString("hex") : null,
    userAgent: (fields & PhisAccessFieldBit.userAgent) !== 0 ? row.user_agent : null,
  };
}

/**
 * The records after a cursor, in (transaction, id) order, only those whose transaction every other has seen
 * finish (`tx < pg_snapshot_xmin(pg_current_snapshot())`), so one committed late is never skipped. `fields`
 * is what the caller's grant lets it see of the optional ones; the rest is null whatever the row holds.
 *
 * `Gap`: the cursor was unreadable, or its row is gone while records after it remain -- retention reached
 * past it, and what lay between may be lost.
 */
export async function readPhisAccessRecords(
  siteId: number,
  input: { after: string | null; limit: number; fields: number },
  pool: Pool = getPool(),
): Promise<{ records: PhisAccessRecord[]; next: string | null; flags: number }> {
  const limit = Math.min(Math.max(Math.trunc(input.limit), 1), PHIS_ACCESS_READ_MAX_RECORDS);
  const cursor = input.after === null ? null : decodePhisAccessCursor(input.after);
  let flags = 0;
  if (input.after !== null && cursor === null) flags |= PhisAccessReadFlag.Gap;
  if (cursor) {
    const { rows } = await pool.query<{ present: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM phis.access_records WHERE site_id = $1 AND id = $2::bigint AND tx = $3::text::xid8) AS present`,
      [siteId, cursor.id, cursor.tx],
    );
    if (!rows[0]?.present) {
      // Its row is gone. If rows after it exist, retention (or a purge) may have taken some between.
      const { rows: later } = await pool.query<{ later: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM phis.access_records WHERE site_id = $1 AND (tx, id) > ($2::text::xid8, $3::bigint)) AS later`,
        [siteId, cursor.tx, cursor.id],
      );
      if (later[0]?.later) flags |= PhisAccessReadFlag.Gap;
    }
  }
  const { rows } = await pool.query<RecordRow>(
    `SELECT r.tx::text AS tx, r.id::text AS id, r.source_id, src.kind, src.label,
            r.origin, r.ts, r.method, r.path, r.status, r.bytes::text AS bytes, r.duration_ms, r.locale, r.language,
            r.referrer_host, r.agent_kind, r.browser, r.browser_major, r.platform, r.device, r.bot_name, r.flags,
            r.ip_prefix::text AS ip_prefix, r.visitor_key, r.user_agent
     FROM phis.access_records r
     JOIN phis.access_sources src ON src.id = r.source_id
     WHERE r.site_id = $1
       AND (r.tx, r.id) > ($2::text::xid8, $3::bigint)
       AND r.tx < pg_snapshot_xmin(pg_current_snapshot())
     ORDER BY r.tx, r.id
     LIMIT $4`,
    [siteId, cursor?.tx ?? "0", cursor?.id ?? "0", limit],
  );
  const last = rows[rows.length - 1];
  return {
    records: rows.map((row) => toRecord(row, input.fields)),
    next: last ? encodePhisAccessCursor(last.tx, last.id) : input.after,
    flags,
  };
}

export type PhisAccessSourceReport = PhisAccessSourceInfo & {
  label: string;
  accepted: number;
  rejected: number;
  foreign: number;
};

/**
 * The Site's sources with their counters. `lagging`: recording is on and nothing arrived for ten minutes or
 * three send intervals, whichever is longer. A quiet Site looks the same as a stuck process; the figure is
 * a hint, not a verdict.
 */
export async function listPhisAccessSources(
  siteId: number,
  state: Pick<PhisAccessSiteState, "moduleActive" | "hasGrant" | "settings">,
  pool: Pool = getPool(),
): Promise<PhisAccessSourceReport[]> {
  const { rows } = await pool.query<{
    id: number;
    kind: number;
    label: string;
    last_at: Date | null;
    dropped: string;
    accepted: string;
    rejected: string;
    foreign_hosts: string;
    oldest_ts: Date | null;
  }>(
    `SELECT src.id, src.kind, src.label, src.last_at, src.dropped::text, src.accepted::text, src.rejected::text,
            src.foreign_hosts::text,
            (SELECT first_row.ts FROM phis.access_records first_row
              WHERE first_row.site_id = src.site_id AND first_row.source_id = src.id
              ORDER BY first_row.tx, first_row.id LIMIT 1) AS oldest_ts
     FROM phis.access_sources src
     WHERE src.site_id = $1
     ORDER BY src.id`,
    [siteId],
  );
  const now = Date.now();
  const staleMs = Math.max(600_000, state.settings.sendIntervalSeconds * 3000);
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind as PhisAccessSourceKindValue,
    origin: row.label,
    label: row.label,
    lastAt: row.last_at ? row.last_at.getTime() : null,
    oldestTs: row.oldest_ts ? row.oldest_ts.getTime() : null,
    lagging: state.moduleActive && state.hasGrant && (row.last_at === null || now - row.last_at.getTime() > staleMs),
    dropped: Number(row.dropped),
    accepted: Number(row.accepted),
    rejected: Number(row.rejected),
    foreign: Number(row.foreign_hosts),
  }));
}
