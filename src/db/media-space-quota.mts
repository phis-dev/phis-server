import type { Pool, PoolClient } from "pg";

import { PhisMediaSpaceKind } from "../lib/constants/media-space-kinds.ts";

/*
 * A Media Space's two counters, `reserved_bytes` and `used_bytes`, in SQL the CLI can load as well as
 * the Server: `src/db/media-spaces.ts` is `server-only`, and the CDN pipeline (`src/lib/cdn-publish.mts`)
 * books what it copies into the Site Space from `phis cdn publish` as much as from a request.
 *
 * `media-spaces.ts` keeps its readers and calls these for the statements both sides need, so there is
 * one predicate for what a reservation is measured against.
 */

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * Reserved bytes as a reader must understand them.
 *
 * `media_spaces.reserved_bytes` is a counter, and an upload session that expired without anyone
 * touching it again leaves its share standing in that counter until the next reservation against the
 * same Space releases it. A read therefore discounts what is already dead instead of repairing it --
 * the maintenance contract in `AGENTS.md` gives the repair to the writer and the truth to the reader,
 * over the same predicate, so what is reported free is what the next request will actually grant.
 */
export function liveMediaSpaceReservedBytesSql(alias: string) {
  const space = alias ? `${alias}.` : "";
  return `GREATEST(0, ${space}reserved_bytes - COALESCE((
              SELECT SUM(u.size_bytes)
              FROM phis.media_upload_sessions u
              WHERE u.space_id = ${space}id AND u.expires_at < NOW()
            ), 0))`;
}

/*
 * The operator's limit on a Site's whole media library (`phis.site_media_limits`,
 * `phis site set --media-quota-bytes`): one figure over every Space of the Site, copied CDN files and open
 * CDN uploads included, since they are booked in the Site Space. It is a sum over the Spaces' counters
 * rather than a counter of its own: User Spaces go with their membership by cascade, and about ten
 * statements change the two columns.
 */

/** Per Space what expired upload sessions still hold, discounted as `liveMediaSpaceReservedBytesSql` does. */
const SITE_DEAD_RESERVATIONS_SQL = `SELECT u.space_id, SUM(u.size_bytes) AS bytes
                                      FROM phis.media_upload_sessions u
                                     WHERE u.site_id = $1 AND u.expires_at < NOW()
                                     GROUP BY u.space_id`;

type SiteSpaceBytesRow = { kind: number; used_bytes: string; reserved_bytes: string };

/** What the Site's Spaces hold, one row per kind that has a Space. */
async function readSiteSpaceBytesWithDb(db: Queryable, siteId: number) {
  const { rows } = await db.query<SiteSpaceBytesRow>(
    `WITH dead AS (${SITE_DEAD_RESERVATIONS_SQL})
     SELECT s.kind,
            SUM(s.used_bytes)::text AS used_bytes,
            SUM(GREATEST(0, s.reserved_bytes - COALESCE(dead.bytes, 0)))::text AS reserved_bytes
       FROM phis.media_spaces s
       LEFT JOIN dead ON dead.space_id = s.id
      WHERE s.site_id = $1
      GROUP BY s.kind`,
    [siteId],
  );
  return rows.map((row) => ({ kind: row.kind, usedBytes: Number(row.used_bytes), reservedBytes: Number(row.reserved_bytes) }));
}

/** The operator's limit on the Site, or null where there is none. */
export async function readSiteMediaLimitWithDb(db: Queryable, siteId: number): Promise<number | null> {
  const { rows } = await db.query<{ quota_bytes: string }>(
    `SELECT quota_bytes::text FROM phis.site_media_limits WHERE site_id = $1`,
    [siteId],
  );
  return rows[0] ? Number(rows[0].quota_bytes) : null;
}

/** Sets the operator's limit; `null` lifts it. Only `phis site add` and `phis site set` call it. */
export async function setSiteMediaLimitWithDb(db: Queryable, siteId: number, quotaBytes: number | null) {
  if (quotaBytes === null) {
    await db.query(`DELETE FROM phis.site_media_limits WHERE site_id = $1`, [siteId]);
    return;
  }
  await db.query(
    `INSERT INTO phis.site_media_limits (site_id, quota_bytes) VALUES ($1, $2::bigint)
     ON CONFLICT (site_id) DO UPDATE SET quota_bytes = EXCLUDED.quota_bytes, updated_at = NOW()`,
    [siteId, quotaBytes],
  );
}

export type PhisSiteMediaUsage = {
  /** The operator's limit; null where there is none. */
  quotaBytes: number | null;
  usedBytes: number;
  /** Held for running uploads, without expired sessions. */
  reservedBytes: number;
  spaces: Record<"site" | "user" | "group" | "addon", { usedBytes: number; reservedBytes: number }>;
};

const SITE_USAGE_KINDS = {
  [PhisMediaSpaceKind.Site]: "site",
  [PhisMediaSpaceKind.User]: "user",
  [PhisMediaSpaceKind.Group]: "group",
  [PhisMediaSpaceKind.Addon]: "addon",
} as const;

/** The limit and what counts against it, per kind of Space. */
export async function readSiteMediaUsageWithDb(db: Queryable, siteId: number): Promise<PhisSiteMediaUsage> {
  const quotaBytes = await readSiteMediaLimitWithDb(db, siteId);
  const rows = await readSiteSpaceBytesWithDb(db, siteId);
  const usage: PhisSiteMediaUsage = {
    quotaBytes,
    usedBytes: 0,
    reservedBytes: 0,
    spaces: {
      site: { usedBytes: 0, reservedBytes: 0 },
      user: { usedBytes: 0, reservedBytes: 0 },
      group: { usedBytes: 0, reservedBytes: 0 },
      addon: { usedBytes: 0, reservedBytes: 0 },
    },
  };
  for (const row of rows) {
    const kind = SITE_USAGE_KINDS[row.kind as keyof typeof SITE_USAGE_KINDS];
    if (!kind) throw new Error(`Media Space kind ${row.kind} is not one Core declares.`);
    usage.spaces[kind] = { usedBytes: row.usedBytes, reservedBytes: row.reservedBytes };
    usage.usedBytes += row.usedBytes;
    usage.reservedBytes += row.reservedBytes;
  }
  return usage;
}

/**
 * What the Site's limit leaves for one more file, never negative; null where the Site has none, without
 * summing anything. Unlocked, so an answer for a reader and an early refusal: the reservation decides.
 */
export async function readSiteMediaRoomWithDb(db: Queryable, siteId: number): Promise<number | null> {
  const limit = await readSiteMediaLimitWithDb(db, siteId);
  if (limit === null) return null;
  const rows = await readSiteSpaceBytesWithDb(db, siteId);
  return Math.max(0, limit - rows.reduce((sum, row) => sum + row.usedBytes + row.reservedBytes, 0));
}

/**
 * The limit and what counts against it for every Site, or one, for `phis site list`: one grouped query,
 * whatever the number of Sites.
 */
export async function readSiteMediaFiguresWithDb(db: Queryable, siteId: number | null) {
  const { rows } = await db.query<{ site_id: number; quota_bytes: string | null; used_bytes: string; reserved_bytes: string }>(
    `WITH dead AS (
       SELECT u.space_id, SUM(u.size_bytes) AS bytes
         FROM phis.media_upload_sessions u
        WHERE u.expires_at < NOW() AND ($1::int IS NULL OR u.site_id = $1::int)
        GROUP BY u.space_id
     )
     SELECT s.id AS site_id, l.quota_bytes::text,
            COALESCE(SUM(m.used_bytes), 0)::text AS used_bytes,
            COALESCE(SUM(GREATEST(0, m.reserved_bytes - COALESCE(dead.bytes, 0))), 0)::text AS reserved_bytes
       FROM phis.sites s
       LEFT JOIN phis.site_media_limits l ON l.site_id = s.id
       LEFT JOIN phis.media_spaces m ON m.site_id = s.id
       LEFT JOIN dead ON dead.space_id = m.id
      WHERE $1::int IS NULL OR s.id = $1::int
      GROUP BY s.id, l.quota_bytes`,
    [siteId],
  );
  return new Map(rows.map((row) => [row.site_id, {
    mediaQuotaBytes: row.quota_bytes === null ? null : Number(row.quota_bytes),
    mediaUsedBytes: Number(row.used_bytes),
    mediaReservedBytes: Number(row.reserved_bytes),
  }]));
}

/** What every limited Site has stored, for the Admins' notice: one grouped query over the Sites with a limit. */
export async function readLimitedSiteMediaUseWithDb(db: Queryable) {
  const { rows } = await db.query<{ site_id: number; quota_bytes: string; used_bytes: string }>(
    `SELECT l.site_id, l.quota_bytes::text, COALESCE(SUM(s.used_bytes), 0)::text AS used_bytes
       FROM phis.site_media_limits l
       LEFT JOIN phis.media_spaces s ON s.site_id = l.site_id
      GROUP BY l.site_id, l.quota_bytes`,
  );
  return rows.map((row) => ({ siteId: row.site_id, quotaBytes: Number(row.quota_bytes), usedBytes: Number(row.used_bytes) }));
}

export type PhisMediaReservation = "reserved" | "space-full" | "site-full";

/**
 * Reserves `bytes` in one Space against its effective quota and against the Site's limit. `site-full` is
 * answered first: raising the Space's quota would not help.
 *
 * It needs a transaction. The Site's limit row is locked first, and the Site is summed by a second
 * statement: under READ COMMITTED one statement would keep the snapshot from before it waited for the
 * lock, and two uploads could both take the last room. Lock order: the limit row, then the Space's row. A
 * Site without a limit has no row and takes no Site lock.
 *
 * Both comparisons discount dead reservations exactly as a reader does, so the capacity a Client was
 * shown is the capacity it gets. The counter itself is still raised by the raw amount: releasing those
 * bytes is the business of the statement that also removes their rows, and doing it here would free
 * them twice. An expired session cannot finalize, so nothing discounted here can ever be committed.
 */
export async function reserveMediaSpaceQuotaWithDb(
  client: PoolClient,
  input: { spaceId: number; bytes: number },
): Promise<PhisMediaReservation> {
  const { rows: limits } = await client.query<{ site_id: number; quota_bytes: string }>(
    `SELECT l.site_id, l.quota_bytes::text
       FROM phis.site_media_limits l
      WHERE l.site_id = (SELECT s.site_id FROM phis.media_spaces s WHERE s.id = $1)
        FOR NO KEY UPDATE`,
    [input.spaceId],
  );
  const limit = limits[0];
  if (limit) {
    const held = (await readSiteSpaceBytesWithDb(client, limit.site_id))
      .reduce((sum, row) => sum + row.usedBytes + row.reservedBytes, 0);
    if (held + input.bytes > Number(limit.quota_bytes)) return "site-full";
  }
  const { rows } = await client.query<{ id: number }>(
    `WITH effective AS (
       SELECT s.id,
              COALESCE(
                s.quota_bytes,
                CASE s.kind
                  WHEN ${PhisMediaSpaceKind.User} THEN c.default_user_quota_bytes
                  WHEN ${PhisMediaSpaceKind.Group} THEN c.default_group_quota_bytes
                  WHEN ${PhisMediaSpaceKind.Addon} THEN c.default_addon_quota_bytes
                END
              ) AS quota
       FROM phis.media_spaces s
       LEFT JOIN phis.site_media_config c ON c.site_id = s.site_id
       WHERE s.id = $1
     )
     UPDATE phis.media_spaces s
     SET reserved_bytes = s.reserved_bytes + $2::bigint, updated_at = NOW()
     FROM effective e
     WHERE s.id = e.id AND $2::bigint > 0
       AND (e.quota IS NULL OR s.used_bytes + ${liveMediaSpaceReservedBytesSql("s")} + $2::bigint <= e.quota)
     RETURNING s.id`,
    [input.spaceId, input.bytes],
  );
  return rows[0] ? "reserved" : "space-full";
}

/** Reserves `bytes` without a quota check: what the operator publishes is stored whether or not it fits. */
export async function holdMediaSpaceBytesWithDb(db: Queryable, input: { spaceId: number; bytes: number }) {
  await db.query(
    `UPDATE phis.media_spaces SET reserved_bytes = reserved_bytes + $2, updated_at = NOW() WHERE id = $1`,
    [input.spaceId, input.bytes],
  );
}

/** Gives a reservation back that will not be committed. */
export async function releaseMediaSpaceReservationWithDb(db: Queryable, input: { spaceId: number; bytes: number }) {
  await db.query(
    `UPDATE phis.media_spaces SET reserved_bytes = GREATEST(0, reserved_bytes - $2), updated_at = NOW()
     WHERE id = $1`,
    [input.spaceId, input.bytes],
  );
}

/**
 * Moves reserved bytes to used, for a write that reserved them earlier. Throws where the reservation is
 * not there to move, so the caller's transaction does not record bytes nobody booked.
 */
export async function commitMediaSpaceReservationWithDb(db: Queryable, input: { spaceId: number; bytes: number }) {
  const { rowCount } = await db.query(
    `UPDATE phis.media_spaces
        SET reserved_bytes = GREATEST(0, reserved_bytes - $2), used_bytes = used_bytes + $2, updated_at = NOW()
      WHERE id = $1 AND reserved_bytes >= $2`,
    [input.spaceId, input.bytes],
  );
  if ((rowCount ?? 0) === 0) throw new Error("Media Space quota reservation is no longer available.");
}

/**
 * Changes `used_bytes` by `delta`, without a quota check and never below zero: bytes that are stored
 * whether or not they fit (what the operator publishes, what a bucket check adopts) and bytes that are
 * gone (a CDN file deleted).
 */
export async function changeMediaSpaceUsedBytesWithDb(db: Queryable, input: { spaceId: number; delta: number }) {
  if (input.delta === 0) return;
  await db.query(
    `UPDATE phis.media_spaces SET used_bytes = GREATEST(0, used_bytes + $2), updated_at = NOW() WHERE id = $1`,
    [input.spaceId, input.delta],
  );
}

/**
 * The Site Space's id, or null where the Site has none yet: the Server makes it on the first Media read
 * (`ensureSiteMediaSpace`), which a Site that serves anything has had long before it has a CDN.
 */
export async function readSiteMediaSpaceIdWithDb(db: Queryable, siteId: number): Promise<number | null> {
  const { rows } = await db.query<{ id: number }>(
    `SELECT id FROM phis.media_spaces WHERE site_id = $1 AND kind = ${PhisMediaSpaceKind.Site}`,
    [siteId],
  );
  return rows[0]?.id ?? null;
}

/**
 * The largest object the Site's Media settings allow (`site_media_config.max_object_bytes`), or null
 * where the row was never materialized: the Server writes it on the first Media request, and a reader
 * here does not invent the column's default.
 */
export async function readSiteMaxObjectBytesWithDb(db: Queryable, siteId: number): Promise<number | null> {
  const { rows } = await db.query<{ max_object_bytes: string }>(
    `SELECT max_object_bytes::text FROM phis.site_media_config WHERE site_id = $1`,
    [siteId],
  );
  return rows[0] ? Number(rows[0].max_object_bytes) : null;
}
