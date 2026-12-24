import type { Pool, PoolClient } from "pg";

import { PhisCdnFileOrigin, PhisCdnMintFlag } from "@phis/contracts/addon";

import {
  PHIS_CDN_LIST_LIMIT,
  PhisCdnFileFlags,
  PhisCdnUploadStatusCode,
  type PhisCdnFileRow,
} from "../lib/cdn-core.ts";
import { phiLikePattern } from "../lib/helpers/sql-like.ts";

/*
 * The CDN tables -- `phis.site_cdns`, `phis.site_cdn_files` with `phis.site_cdn_file_origins`, and
 * `phis.site_cdn_uploads` -- for the Server's `cdn:v1`, `cdn-publish:v1` and CDN page, and for
 * `phis cdn`. Every function takes the pool or a transaction's client, because the CLI holds its own.
 */

type Queryable = Pick<Pool | PoolClient, "query">;

export type SiteCdnRecord = {
  siteId: number;
  storageProfileId: number;
  publicBaseUrl: string;
  /** The Storage Profile of the private bucket that holds Private files; null where none is attached. */
  privateStorageProfileId: number | null;
  /** The `server_secrets` reference of the signing secret; set exactly when the private Profile is. */
  signingSecretReference: string | null;
  /** The hosts `cdn-publish:v1` may import from or link to; empty where none is allowed. */
  importHosts: string[];
};

/** The Storage Profile behind a CDN, with what its probe settled (`checksum_algorithm`). */
export type SiteCdnProfileRecord = {
  id: number;
  siteId: number;
  key: string;
  providerId: string;
  config: Record<string, unknown>;
  secretReference: string | null;
  flags: number;
  checksumAlgorithm: string | null;
};

/**
 * A file row with its origin and what it requires; a row the origin sweep missed reads `origin: null`, never
 * as the CLI's. `requires` is read only for a Private row, the one kind that has any.
 */
const FILE_SELECT = `SELECT f.id, f.object_key, f.name, f.version, f.file_name, f.size_bytes, f.sha256, f.content_type,
            f.flags, f.published_at, o.origin, o.addon_id AS origin_addon_id,
            o.actor_user_id AS origin_actor_user_id, o.source_url,
            CASE WHEN (f.flags & ${PhisCdnFileFlags.Private}) <> 0 THEN ARRAY(
              SELECT p.supplier_addon_id || ':' || p.key
                FROM phis.site_cdn_file_requirements r
                JOIN phis.products p ON p.id = r.product_id
               WHERE r.file_id = f.id
               ORDER BY (p.supplier_addon_id || ':' || p.key) COLLATE "C") ELSE NULL END AS requires
       FROM phis.site_cdn_files f
       LEFT JOIN phis.site_cdn_file_origins o ON o.file_id = f.id`;

/**
 * Which files a listing takes by access: public ones, Private ones, or both. What an Add-on reads without
 * `PhisCdnQueryFlag.IncludePrivate` is `public`; the operator's and the CDN page's listings are `all`.
 */
export type SiteCdnAccess = "public" | "private" | "all";

function accessSql(access: SiteCdnAccess, column = "f.flags") {
  if (access === "public") return `(${column} & ${PhisCdnFileFlags.Private}) = 0`;
  if (access === "private") return `(${column} & ${PhisCdnFileFlags.Private}) <> 0`;
  return "TRUE";
}

export async function readSiteCdn(db: Queryable, siteId: number): Promise<SiteCdnRecord | null> {
  const { rows } = await db.query<{
    site_id: number; storage_profile_id: number; public_base_url: string;
    private_storage_profile_id: number | null; signing_secret_reference: string | null; import_hosts: string[];
  }>(
    `SELECT site_id, storage_profile_id, public_base_url, private_storage_profile_id, signing_secret_reference, import_hosts
       FROM phis.site_cdns WHERE site_id = $1`,
    [siteId],
  );
  const row = rows[0];
  return row
    ? {
      siteId: row.site_id,
      storageProfileId: row.storage_profile_id,
      publicBaseUrl: row.public_base_url,
      privateStorageProfileId: row.private_storage_profile_id,
      signingSecretReference: row.signing_secret_reference,
      importHosts: row.import_hosts,
    }
    : null;
}

/**
 * Adds or removes one import host in a single statement, so two concurrent calls cannot overwrite each other.
 * Returns the list afterwards, or null where nothing changed (host already there, or not there, or no CDN).
 * Written only by `phis cdn import-hosts`.
 */
export async function changeSiteCdnImportHost(
  db: Queryable,
  siteId: number,
  host: string,
  change: "add" | "remove",
): Promise<string[] | null> {
  const { rows } = await db.query<{ import_hosts: string[] }>(
    change === "add"
      ? `UPDATE phis.site_cdns SET import_hosts = array_append(import_hosts, $2::text), updated_at = NOW()
          WHERE site_id = $1 AND NOT ($2::text = ANY(import_hosts)) RETURNING import_hosts`
      : `UPDATE phis.site_cdns SET import_hosts = array_remove(import_hosts, $2::text), updated_at = NOW()
          WHERE site_id = $1 AND $2::text = ANY(import_hosts) RETURNING import_hosts`,
    [siteId, host],
  );
  return rows[0]?.import_hosts ?? null;
}

/**
 * Binds the private bucket and the signing secret to a Site's CDN, or moves them (`phis cdn attach
 * --private-profile`, `phis cdn rotate-secret`). The CHECK holds both together and the private Profile apart
 * from the public one.
 */
export async function setSiteCdnPrivate(db: Queryable, input: {
  siteId: number;
  privateStorageProfileId: number;
  signingSecretReference: string;
}) {
  const { rowCount } = await db.query(
    `UPDATE phis.site_cdns SET private_storage_profile_id = $2, signing_secret_reference = $3, updated_at = NOW()
      WHERE site_id = $1`,
    [input.siteId, input.privateStorageProfileId, input.signingSecretReference],
  );
  return rowCount === 1;
}

export async function readSiteCdnProfile(
  db: Queryable,
  siteId: number,
  where: { id: number } | { key: string },
): Promise<SiteCdnProfileRecord | null> {
  const byId = "id" in where;
  const { rows } = await db.query<{
    id: number; site_id: number; key: string; provider_id: string; config: Record<string, unknown>;
    secret_reference: string | null; flags: number; checksum_algorithm: string | null;
  }>(
    `SELECT id, site_id, key, provider_id, config, secret_reference, flags, checksum_algorithm
       FROM phis.media_storage_profiles WHERE site_id = $1 AND ${byId ? "id = $2" : "key = $2"}`,
    [siteId, byId ? where.id : where.key],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    siteId: row.site_id,
    key: row.key,
    providerId: row.provider_id,
    config: row.config ?? {},
    secretReference: row.secret_reference,
    flags: row.flags,
    checksumAlgorithm: row.checksum_algorithm,
  };
}

/**
 * One file by key, Private or not: whoever hands it on decides whether its caller may see a Private one.
 * Withdrawn files only where asked for: an Add-on never sees them.
 */
export async function readSiteCdnFile(
  db: Queryable,
  siteId: number,
  key: string,
  options: { includeWithdrawn?: boolean } = {},
): Promise<PhisCdnFileRow | null> {
  const { rows } = await db.query<PhisCdnFileRow>(
    `${FILE_SELECT}
      WHERE f.site_id = $1 AND f.object_key = $2 AND ($3::boolean OR (f.flags & $4::int) = 0)`,
    [siteId, key, options.includeWithdrawn === true, PhisCdnFileFlags.Withdrawn],
  );
  return rows[0] ?? null;
}

/**
 * Ordered by name, then newest first; at most `PHIS_CDN_LIST_LIMIT` unless `all`. Copies and links alike,
 * unless `copiesOnly` -- what the bucket check compares, since a link has nothing in the bucket. `access`
 * is `all` unless stated: what a caller hands to an Add-on states `public` or, with `IncludePrivate`, `all`.
 */
export async function listSiteCdnFiles(
  db: Queryable,
  siteId: number,
  options: {
    name?: string | null; limit?: number; includeWithdrawn?: boolean; all?: boolean; copiesOnly?: boolean; access?: SiteCdnAccess;
  } = {},
): Promise<PhisCdnFileRow[]> {
  const limit = options.all ? null : Math.min(Math.max(1, Math.trunc(options.limit ?? PHIS_CDN_LIST_LIMIT)), PHIS_CDN_LIST_LIMIT);
  const { rows } = await db.query<PhisCdnFileRow>(
    `${FILE_SELECT}
      WHERE f.site_id = $1 AND ($2::text IS NULL OR f.name = $2) AND ($3::boolean OR (f.flags & $4::int) = 0)
        AND (NOT $6::boolean OR (f.flags & $7::int) = 0) AND ${accessSql(options.access ?? "all")}
      ORDER BY f.name, f.published_at DESC, f.object_key
      LIMIT $5`,
    [
      siteId, options.name ?? null, options.includeWithdrawn === true, PhisCdnFileFlags.Withdrawn, limit,
      options.copiesOnly === true, PhisCdnFileFlags.Linked,
    ],
  );
  return rows;
}

/** Where a page of `cdn:v1` `filesPage` resumes: the last row's name, publication instant in microseconds and key. */
export type SiteCdnFilesPagePosition = { name: string; publishedMicros: string; key: string };

/**
 * One page of the offered files, in `listSiteCdnFiles`'s order (name, then newest first, then key), after
 * `after`, and the position of its last row where more follow. Keyset over the exact microsecond, so a page
 * boundary never skips or repeats a row published in the same millisecond.
 */
export async function listSiteCdnFilesPage(
  db: Queryable,
  siteId: number,
  options: { name: string | null; limit: number; after: SiteCdnFilesPagePosition | null; access: Exclude<SiteCdnAccess, "private"> },
): Promise<{ rows: PhisCdnFileRow[]; next: SiteCdnFilesPagePosition | null }> {
  const { rows } = await db.query<PhisCdnFileRow & { published_us: string }>(
    `SELECT m.*, (EXTRACT(EPOCH FROM m.published_at) * 1000000)::bigint::text AS published_us FROM (
       ${FILE_SELECT}
        WHERE f.site_id = $1 AND ($2::text IS NULL OR f.name = $2) AND (f.flags & $3::int) = 0 AND ${accessSql(options.access)}
     ) m
     WHERE $4::text IS NULL
        OR m.name > $4
        OR (m.name = $4 AND ((EXTRACT(EPOCH FROM m.published_at) * 1000000)::bigint < $5::bigint
          OR ((EXTRACT(EPOCH FROM m.published_at) * 1000000)::bigint = $5::bigint AND m.object_key > $6)))
     ORDER BY m.name, m.published_at DESC, m.object_key
     LIMIT $7`,
    [
      siteId, options.name, PhisCdnFileFlags.Withdrawn, options.after?.name ?? null, options.after?.publishedMicros ?? null,
      options.after?.key ?? null, options.limit + 1,
    ],
  );
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  return {
    rows: page,
    next: rows.length > options.limit && last ? { name: last.name, publishedMicros: last.published_us, key: last.object_key } : null,
  };
}

export type SiteCdnAdminListQuery = {
  q: string | null;
  name: string | null;
  state: "offered" | "withdrawn" | "deleted" | "all";
  access: SiteCdnAccess;
  sort: "publishedAt" | "name";
  dir: "asc" | "desc";
  page: number;
  pageSize: number;
};

/** One page of the CDN page's listing and the number of files that match, in one statement. */
export async function listSiteCdnFilesForAdmin(
  db: Queryable,
  siteId: number,
  query: SiteCdnAdminListQuery,
): Promise<{ rows: PhisCdnFileRow[]; total: number }> {
  const { Withdrawn, Deleted } = PhisCdnFileFlags;
  const state = {
    offered: `(f.flags & ${Withdrawn}) = 0`,
    withdrawn: `(f.flags & ${Withdrawn}) <> 0 AND (f.flags & ${Deleted}) = 0`,
    deleted: `(f.flags & ${Deleted}) <> 0`,
    all: "TRUE",
  }[query.state];
  const dir = query.dir === "asc" ? "ASC" : "DESC";
  const order = query.sort === "name"
    ? `m.name ${dir}, m.published_at DESC, m.object_key`
    : `m.published_at ${dir}, m.object_key`;
  const { rows } = await db.query<PhisCdnFileRow & { total: number }>(
    `WITH matched AS (
       ${FILE_SELECT}
        WHERE f.site_id = $1 AND ${state} AND ${accessSql(query.access)}
          AND ($2::text IS NULL OR f.name = $2)
          AND ($3::text IS NULL OR f.name ILIKE $3 ESCAPE '\\' OR f.file_name ILIKE $3 ESCAPE '\\')
     ), counted AS (SELECT COUNT(*)::int AS total FROM matched)
     SELECT c.total, m.*
       FROM counted c
       LEFT JOIN LATERAL (SELECT * FROM matched m ORDER BY ${order} LIMIT $4 OFFSET $5) m ON TRUE`,
    [
      siteId,
      query.name,
      query.q ? phiLikePattern(query.q) : null,
      query.pageSize,
      (query.page - 1) * query.pageSize,
    ],
  );
  const total = rows[0]?.total ?? 0;
  return { rows: rows.filter((row) => row.object_key != null), total };
}

export type SiteCdnFileOriginInput = {
  origin: number;
  addonId: string | null;
  actorUserId: number | null;
  sourceUrl: string | null;
};

/**
 * Records a published file and where it came from, in one statement. False where the key was taken in
 * the meantime: a key is written once.
 */
export async function insertSiteCdnFile(db: Queryable, input: {
  siteId: number;
  key: string;
  name: string;
  version: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  /**
   * `PhisCdnFileFlags.Linked` for a link, `PhisCdnFileFlags.Private` for a gated file, and the platform bits
   * (`encodePhisCdnPlatformFlags`).
   */
  flags: number;
  origin: SiteCdnFileOriginInput;
  /** `phis.products` ids a Private file requires (`readSiteCdnRequiredProducts`); empty for a public one. */
  requiredProductIds?: readonly number[];
}): Promise<boolean> {
  const required = [...(input.requiredProductIds ?? [])];
  const gated = (input.flags & PhisCdnFileFlags.Private) !== 0;
  if (gated !== required.length > 0) {
    throw new Error(`${input.key}: a Private file requires at least one product, and a public one none.`);
  }
  const { rows } = await db.query<{ id: string }>(
    `WITH inserted AS (
       INSERT INTO phis.site_cdn_files (site_id, object_key, name, version, file_name, size_bytes, sha256, content_type, flags)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (site_id, object_key) DO NOTHING
       RETURNING id
     ), origin AS (
       INSERT INTO phis.site_cdn_file_origins (file_id, origin, addon_id, actor_user_id, source_url)
       SELECT id, $10, $11, $12, $13 FROM inserted
     ), required AS (
       INSERT INTO phis.site_cdn_file_requirements (file_id, product_id)
       SELECT inserted.id, product_id FROM inserted CROSS JOIN unnest($14::int[]) AS product_id
     )
     SELECT id::text FROM inserted`,
    [
      input.siteId, input.key, input.name, input.version, input.fileName, input.sizeBytes, input.sha256,
      input.contentType, input.flags, input.origin.origin, input.origin.addonId, input.origin.actorUserId,
      input.origin.sourceUrl, required,
    ],
  );
  return rows.length === 1;
}

/**
 * The `phis.products` ids of the products a Private file is to require, in the order asked; null where one of
 * them is not a product of this Site. Any state counts: what the file requires is the product, not its
 * offer, and a locked product simply entitles nobody (`entitlements:v1`).
 */
export async function readSiteCdnRequiredProducts(db: Queryable, siteId: number, productIds: readonly string[]): Promise<number[] | null> {
  if (productIds.length === 0) return [];
  const { rows } = await db.query<{ id: number; product: string }>(
    `SELECT id, supplier_addon_id || ':' || key AS product FROM phis.products
      WHERE site_id = $1 AND supplier_addon_id || ':' || key = ANY($2::text[])`,
    [siteId, [...productIds]],
  );
  const byProduct = new Map(rows.map((row) => [row.product, row.id]));
  const ids = productIds.map((product) => byProduct.get(product));
  return ids.every((id): id is number => id !== undefined) ? ids : null;
}

/**
 * Replaces what a Private file requires (`phis cdn access`, the CDN page's access update): the one thing about
 * it that changes after publishing. False where the key is no Private file of the Site.
 */
export async function replaceSiteCdnFileRequirements(db: Queryable, input: {
  siteId: number;
  key: string;
  requiredProductIds: readonly number[];
}): Promise<boolean> {
  if (input.requiredProductIds.length === 0) throw new Error("A Private file requires at least one product.");
  const { rows } = await db.query<{ id: string }>(
    `WITH file AS (
       SELECT id FROM phis.site_cdn_files
        WHERE site_id = $1 AND object_key = $2 AND (flags & ${PhisCdnFileFlags.Private}) <> 0
        FOR UPDATE
     ), cleared AS (
       DELETE FROM phis.site_cdn_file_requirements r USING file
        WHERE r.file_id = file.id AND NOT (r.product_id = ANY($3::int[]))
     ), added AS (
       INSERT INTO phis.site_cdn_file_requirements (file_id, product_id)
       SELECT file.id, product_id FROM file CROSS JOIN unnest($3::int[]) AS product_id
       ON CONFLICT DO NOTHING
     )
     SELECT id::text FROM file`,
    [input.siteId, input.key, [...input.requiredProductIds]],
  );
  return rows.length === 1;
}

/**
 * Marks a file withdrawn, and with `removalAsked` that its bytes are to go. False where there is no such
 * file or it already was withdrawn.
 */
export async function withdrawSiteCdnFile(
  db: Queryable,
  siteId: number,
  key: string,
  options: { removalAsked?: boolean } = {},
): Promise<boolean> {
  const removal = options.removalAsked === true ? PhisCdnFileFlags.RemovalAsked : 0;
  const { rowCount } = await db.query(
    `UPDATE phis.site_cdn_files SET flags = flags | $3::int | $4::int
      WHERE site_id = $1 AND object_key = $2 AND (flags & $3::int) = 0`,
    [siteId, key, PhisCdnFileFlags.Withdrawn, removal],
  );
  if (rowCount === 1) return true;
  if (removal !== 0) {
    await db.query(
      `UPDATE phis.site_cdn_files SET flags = flags | $3::int WHERE site_id = $1 AND object_key = $2`,
      [siteId, key, removal],
    );
  }
  return false;
}

/**
 * Points an Add-on's link at the address its source names now. Only an offered link of that Add-on whose
 * bytes (SHA-256 and size) are the ones recorded moves: the file stays the same, only where it lies does
 * not. False where nothing matched -- another file, a copy, a withdrawn link, or the address already.
 */
export async function moveSiteCdnLinkSource(db: Queryable, input: {
  siteId: number;
  key: string;
  addonId: string;
  sha256: string;
  sizeBytes: number;
  sourceUrl: string;
}): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE phis.site_cdn_file_origins o SET source_url = $6
       FROM phis.site_cdn_files f
      WHERE o.file_id = f.id AND f.site_id = $1 AND f.object_key = $2
        AND o.origin = $7::smallint AND o.addon_id = $3
        AND f.sha256 = $4 AND f.size_bytes = $5::bigint
        AND (f.flags & $8::int) = $9::int
        AND o.source_url IS DISTINCT FROM $6`,
    [
      input.siteId, input.key, input.addonId, input.sha256, input.sizeBytes, input.sourceUrl, PhisCdnFileOrigin.Addon,
      PhisCdnFileFlags.Linked | PhisCdnFileFlags.Withdrawn, PhisCdnFileFlags.Linked,
    ],
  );
  return rowCount === 1;
}

/**
 * Marks a file withdrawn and deleted. Null where it already was deleted (or does not exist), else what a
 * caller needs to give the Space its bytes back: a copy's size, and none for a link.
 */
export async function markSiteCdnFileDeleted(
  db: Queryable,
  siteId: number,
  key: string,
): Promise<{ storedBytes: number } | null> {
  const { rows } = await db.query<{ size_bytes: string; flags: number }>(
    `UPDATE phis.site_cdn_files SET flags = flags | $3::int | $4::int
      WHERE site_id = $1 AND object_key = $2 AND (flags & $4::int) = 0
      RETURNING size_bytes::text, flags`,
    [siteId, key, PhisCdnFileFlags.Withdrawn, PhisCdnFileFlags.Deleted],
  );
  const row = rows[0];
  if (!row) return null;
  return { storedBytes: (row.flags & PhisCdnFileFlags.Linked) !== 0 ? 0 : Number(row.size_bytes) };
}

/** What the Site's copied files that still have their bytes hold: what a detach gives the Site Space back. */
export async function sumSiteCdnStoredBytes(db: Queryable, siteId: number): Promise<number> {
  const { rows } = await db.query<{ bytes: string }>(
    `SELECT COALESCE(SUM(size_bytes), 0)::text AS bytes FROM phis.site_cdn_files
      WHERE site_id = $1 AND (flags & $2::int) = 0`,
    [siteId, PhisCdnFileFlags.Deleted | PhisCdnFileFlags.Linked],
  );
  return Number(rows[0]?.bytes ?? 0);
}

/**
 * Whether anybody but this Add-on holds `name`: a catalogued file of another origin (the operator's, a
 * Maintainer's upload, another Add-on's, or one without an origin row), or an open upload of one. An
 * Add-on imports and links only under a name that is new or wholly its own.
 */
export async function isSiteCdnNameHeldByOthers(db: Queryable, siteId: number, name: string, addonId: string) {
  const { rows } = await db.query<{ held: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM phis.site_cdn_files f
         LEFT JOIN phis.site_cdn_file_origins o ON o.file_id = f.id
        WHERE f.site_id = $1 AND f.name = $2
          AND (o.origin IS DISTINCT FROM $3::smallint OR o.addon_id IS DISTINCT FROM $4)
     ) OR EXISTS (
       SELECT 1 FROM phis.site_cdn_uploads u
        WHERE u.site_id = $1 AND u.name = $2 AND u.status < $5::smallint
          AND (u.origin <> $3::smallint OR u.addon_id IS DISTINCT FROM $4)
     ) AS held`,
    [siteId, name, PhisCdnFileOrigin.Addon, addonId, PhisCdnUploadStatusCode.Published],
  );
  return rows[0]?.held === true;
}

/* ---------------------------------------------------------------------------------------------- */
/* Uploads: a Maintainer's upload from the CDN page and an Add-on's import, one open row per key.   */
/* ---------------------------------------------------------------------------------------------- */

export type SiteCdnUploadRecord = {
  token: string;
  siteId: number;
  key: string;
  name: string;
  version: string;
  fileName: string;
  sizeBytes: number;
  contentType: string;
  partSizeBytes: number;
  partSha256: string[] | null;
  expectedSha256: string | null;
  /** The platform bits the file is recorded with (`encodePhisCdnPlatformFlags`). */
  fileFlags: number;
  origin: number;
  actorUserId: number | null;
  addonId: string | null;
  sourceUrl: string | null;
  status: number;
  providerUploadId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  heartbeatAt: string | null;
  expiresAt: string;
};

type UploadRow = {
  token: string; site_id: number; object_key: string; name: string; version: string; file_name: string;
  size_bytes: string; content_type: string; part_size_bytes: string; part_sha256: string[] | null;
  expected_sha256: string | null; file_flags: number; origin: number; actor_user_id: number | null;
  addon_id: string | null; source_url: string | null; status: number; provider_upload_id: string | null;
  error_code: string | null; error_message: string | null; heartbeat_at: Date | null; expires_at: Date;
};

const UPLOAD_COLUMNS = `token, site_id, object_key, name, version, file_name, size_bytes::text, content_type,
  part_size_bytes::text, part_sha256, expected_sha256, file_flags, origin, actor_user_id, addon_id, source_url,
  status, provider_upload_id, error_code, error_message, heartbeat_at, expires_at`;

function mapUpload(row: UploadRow): SiteCdnUploadRecord {
  return {
    token: row.token,
    siteId: row.site_id,
    key: row.object_key,
    name: row.name,
    version: row.version,
    fileName: row.file_name,
    sizeBytes: Number(row.size_bytes),
    contentType: row.content_type,
    partSizeBytes: Number(row.part_size_bytes),
    partSha256: row.part_sha256,
    expectedSha256: row.expected_sha256,
    fileFlags: row.file_flags,
    origin: row.origin,
    actorUserId: row.actor_user_id,
    addonId: row.addon_id,
    sourceUrl: row.source_url,
    status: row.status,
    providerUploadId: row.provider_upload_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    heartbeatAt: row.heartbeat_at ? new Date(row.heartbeat_at).toISOString() : null,
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

/**
 * Opens an upload. Null where one of the same key is open already: the partial unique index on open
 * rows is the lock, so two Maintainers, or a Maintainer and an Add-on, never write one key at once.
 */
export async function insertSiteCdnUpload(db: Queryable, input: {
  token: string;
  siteId: number;
  key: string;
  name: string;
  version: string;
  fileName: string;
  sizeBytes: number;
  contentType: string;
  partSizeBytes: number;
  partSha256: string[] | null;
  expectedSha256: string | null;
  fileFlags: number;
  origin: number;
  actorUserId: number | null;
  addonId: string | null;
  sourceUrl: string | null;
  providerUploadId: string | null;
  ttlMs: number;
}): Promise<SiteCdnUploadRecord | null> {
  const { rows } = await db.query<UploadRow>(
    `INSERT INTO phis.site_cdn_uploads (token, site_id, object_key, name, version, file_name, size_bytes, content_type,
       part_size_bytes, part_sha256, expected_sha256, file_flags, origin, actor_user_id, addon_id, source_url, status,
       provider_upload_id, heartbeat_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18, NOW(),
       NOW() + MAKE_INTERVAL(secs => $19::float8 / 1000))
     ON CONFLICT (site_id, object_key) WHERE status < ${PhisCdnUploadStatusCode.Published} DO NOTHING
     RETURNING ${UPLOAD_COLUMNS}`,
    [
      input.token, input.siteId, input.key, input.name, input.version, input.fileName, input.sizeBytes,
      input.contentType, input.partSizeBytes, input.partSha256 ? JSON.stringify(input.partSha256) : null,
      input.expectedSha256, input.fileFlags, input.origin, input.actorUserId, input.addonId, input.sourceUrl,
      PhisCdnUploadStatusCode.Pending, input.providerUploadId, input.ttlMs,
    ],
  );
  return rows[0] ? mapUpload(rows[0]) : null;
}

/** Every upload of the Site that has not ended: what still holds an object or an assembly in a bucket. */
export async function listOpenSiteCdnUploads(db: Queryable, siteId: number): Promise<SiteCdnUploadRecord[]> {
  const { rows } = await db.query<UploadRow>(
    `SELECT ${UPLOAD_COLUMNS} FROM phis.site_cdn_uploads
      WHERE site_id = $1 AND status < ${PhisCdnUploadStatusCode.Published}
      ORDER BY created_at, token`,
    [siteId],
  );
  return rows.map(mapUpload);
}

/** Sets the Provider's name for the assembly once the plan exists. */
export async function setSiteCdnUploadProviderId(db: Queryable, token: string, providerUploadId: string) {
  await db.query(
    `UPDATE phis.site_cdn_uploads SET provider_upload_id = $2, updated_at = NOW() WHERE token = $1`,
    [token, providerUploadId],
  );
}

export async function readSiteCdnUpload(db: Queryable, token: string): Promise<SiteCdnUploadRecord | null> {
  const { rows } = await db.query<UploadRow>(`SELECT ${UPLOAD_COLUMNS} FROM phis.site_cdn_uploads WHERE token = $1`, [token]);
  return rows[0] ? mapUpload(rows[0]) : null;
}

/** The open upload of a key, if any. */
export async function readOpenSiteCdnUpload(db: Queryable, siteId: number, key: string): Promise<SiteCdnUploadRecord | null> {
  const { rows } = await db.query<UploadRow>(
    `SELECT ${UPLOAD_COLUMNS} FROM phis.site_cdn_uploads
      WHERE site_id = $1 AND object_key = $2 AND status < ${PhisCdnUploadStatusCode.Published}`,
    [siteId, key],
  );
  return rows[0] ? mapUpload(rows[0]) : null;
}

/** Whether the Site has any open upload: a detach waits for them. */
export async function hasOpenSiteCdnUploads(db: Queryable, siteId: number) {
  const { rows } = await db.query<{ open: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM phis.site_cdn_uploads WHERE site_id = $1 AND status < $2::smallint) AS open`,
    [siteId, PhisCdnUploadStatusCode.Published],
  );
  return rows[0]?.open === true;
}

/**
 * Says an open upload is still being sent, and pushes its expiry `ttlMs` ahead; a pending one becomes
 * `uploading`. False where it is not open (any more).
 */
export async function renewSiteCdnUpload(db: Queryable, token: string, ttlMs: number) {
  const { rowCount } = await db.query(
    `UPDATE phis.site_cdn_uploads
        SET heartbeat_at = NOW(), expires_at = NOW() + MAKE_INTERVAL(secs => $2::float8 / 1000), updated_at = NOW(),
            status = CASE WHEN status = $3::smallint THEN $4::smallint ELSE status END
      WHERE token = $1 AND status IN ($3::smallint, $4::smallint)`,
    [token, ttlMs, PhisCdnUploadStatusCode.Pending, PhisCdnUploadStatusCode.Uploading],
  );
  return rowCount === 1;
}

/**
 * Takes an Add-on's import over, whose row is parked (no heartbeat) or abandoned (a heartbeat older than
 * `lapseMs`), and gives it the source asked for now. One statement, so of two callers one wins. The new
 * token is the fence: renew, park and end all go by token, so a worker that wakes up changes nothing. Null
 * where the row is being worked on, has ended, or is not an import (`source_url` excludes a put).
 */
export async function claimSiteCdnImport(db: Queryable, input: {
  token: string;
  newToken: string;
  lapseMs: number;
  sourceUrl: string;
  ttlMs: number;
}): Promise<SiteCdnUploadRecord | null> {
  const { rows } = await db.query<UploadRow>(
    `UPDATE phis.site_cdn_uploads
        SET token = $2, heartbeat_at = NOW(), expires_at = NOW() + MAKE_INTERVAL(secs => $3::float8 / 1000),
            source_url = $4, error_code = NULL, error_message = NULL, updated_at = NOW()
      WHERE token = $1 AND origin = $5::smallint AND source_url IS NOT NULL AND status IN ($6::smallint, $7::smallint)
        AND (heartbeat_at IS NULL OR heartbeat_at < NOW() - MAKE_INTERVAL(secs => $8::float8 / 1000))
      RETURNING ${UPLOAD_COLUMNS}`,
    [
      input.token, input.newToken, input.ttlMs, input.sourceUrl, PhisCdnFileOrigin.Addon,
      PhisCdnUploadStatusCode.Pending, PhisCdnUploadStatusCode.Uploading, input.lapseMs,
    ],
  );
  return rows[0] ? mapUpload(rows[0]) : null;
}

/**
 * Leaves an interrupted import for a later call: `uploading` without a heartbeat, why it stopped, its
 * reservation and its parts kept for `ttlMs`. False where the row is not this worker's any more.
 */
export async function parkSiteCdnImport(db: Queryable, token: string, error: { code: string; message: string }, ttlMs: number) {
  const { rowCount } = await db.query(
    `UPDATE phis.site_cdn_uploads
        SET status = $2::smallint, heartbeat_at = NULL, error_code = $3, error_message = $4,
            expires_at = NOW() + MAKE_INTERVAL(secs => $5::float8 / 1000), updated_at = NOW()
      WHERE token = $1 AND status IN ($6::smallint, $2::smallint)`,
    [token, PhisCdnUploadStatusCode.Uploading, error.code, error.message.slice(0, 1000), ttlMs, PhisCdnUploadStatusCode.Pending],
  );
  return rowCount === 1;
}

/** Moves a pending or uploading upload to `hashing`. False where it was not in either. */
export async function startSiteCdnUploadHashing(db: Queryable, token: string) {
  const { rowCount } = await db.query(
    `UPDATE phis.site_cdn_uploads SET status = $2::smallint, heartbeat_at = NOW(), updated_at = NOW()
      WHERE token = $1 AND status IN ($3::smallint, $4::smallint)`,
    [token, PhisCdnUploadStatusCode.Hashing, PhisCdnUploadStatusCode.Pending, PhisCdnUploadStatusCode.Uploading],
  );
  return rowCount === 1;
}

/** Says the hashing of an upload is alive, so the prune job does not take it over. */
export async function beatSiteCdnUploadHashing(db: Queryable, token: string) {
  await db.query(
    `UPDATE phis.site_cdn_uploads SET heartbeat_at = NOW(), updated_at = NOW() WHERE token = $1 AND status = $2::smallint`,
    [token, PhisCdnUploadStatusCode.Hashing],
  );
}

/**
 * Takes over a `hashing` upload whose heartbeat stopped -- the instance doing it died. Only one caller
 * wins, because the claim renews the heartbeat it is conditioned on.
 */
export async function claimStaleSiteCdnUploadHashing(db: Queryable, lapseMs: number, limit: number): Promise<SiteCdnUploadRecord[]> {
  const { rows } = await db.query<UploadRow>(
    `UPDATE phis.site_cdn_uploads SET heartbeat_at = NOW(), updated_at = NOW()
      WHERE token IN (
        SELECT token FROM phis.site_cdn_uploads
         WHERE status = $1::smallint
           AND (heartbeat_at IS NULL OR heartbeat_at < NOW() - MAKE_INTERVAL(secs => $2::float8 / 1000))
         ORDER BY heartbeat_at NULLS FIRST
         LIMIT $3::int
         FOR UPDATE SKIP LOCKED)
      RETURNING ${UPLOAD_COLUMNS}`,
    [PhisCdnUploadStatusCode.Hashing, lapseMs, limit],
  );
  return rows.map(mapUpload);
}

/**
 * Ends an upload as `published`, `failed` or `aborted`. Null where it had ended already, so whoever gets
 * the row is the one caller that gives its reservation back (or commits it).
 */
export async function endSiteCdnUpload(
  db: Queryable,
  token: string,
  status: number,
  error: { code: string; message: string } | null = null,
  options: { from?: readonly number[] } = {},
): Promise<SiteCdnUploadRecord | null> {
  const from = options.from ?? [PhisCdnUploadStatusCode.Pending, PhisCdnUploadStatusCode.Uploading, PhisCdnUploadStatusCode.Hashing];
  const { rows } = await db.query<UploadRow>(
    `UPDATE phis.site_cdn_uploads
        SET status = $2::smallint, error_code = $3, error_message = $4, updated_at = NOW()
      WHERE token = $1 AND status = ANY($5::smallint[])
      RETURNING ${UPLOAD_COLUMNS}`,
    [token, status, error?.code ?? null, error ? error.message.slice(0, 1000) : null, from],
  );
  return rows[0] ? mapUpload(rows[0]) : null;
}

/** Open uploads whose expiry passed: no heartbeat, part or import kept them alive. Oldest first. */
export async function listExpiredSiteCdnUploads(db: Queryable, limit: number): Promise<SiteCdnUploadRecord[]> {
  const { rows } = await db.query<UploadRow>(
    `SELECT ${UPLOAD_COLUMNS} FROM phis.site_cdn_uploads
      WHERE status IN ($1::smallint, $2::smallint) AND expires_at < NOW()
      ORDER BY expires_at LIMIT $3::int`,
    [PhisCdnUploadStatusCode.Pending, PhisCdnUploadStatusCode.Uploading, limit],
  );
  return rows.map(mapUpload);
}

/** Forgets ended uploads older than `olderThanMs`; the catalogue keeps what was published. */
export async function forgetEndedSiteCdnUploads(db: Queryable, olderThanMs: number, limit: number) {
  const { rowCount } = await db.query(
    `DELETE FROM phis.site_cdn_uploads
      WHERE token IN (
        SELECT token FROM phis.site_cdn_uploads
         WHERE status >= $1::smallint AND updated_at < NOW() - MAKE_INTERVAL(secs => $2::float8 / 1000)
         ORDER BY updated_at LIMIT $3::int
         FOR UPDATE SKIP LOCKED)`,
    [PhisCdnUploadStatusCode.Published, olderThanMs, limit],
  );
  return rowCount ?? 0;
}

/** Counts for `phis maintain --task cdn-uploads --dry-run`. */
export async function countSiteCdnUploadMaintenance(db: Queryable, lapseMs: number, olderThanMs: number) {
  const { rows } = await db.query<{ expired: number; stale: number; ended: number }>(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ($1::smallint, $2::smallint) AND expires_at < NOW())::int AS expired,
       COUNT(*) FILTER (WHERE status = $3::smallint
         AND (heartbeat_at IS NULL OR heartbeat_at < NOW() - MAKE_INTERVAL(secs => $4::float8 / 1000)))::int AS stale,
       COUNT(*) FILTER (WHERE status >= $5::smallint
         AND updated_at < NOW() - MAKE_INTERVAL(secs => $6::float8 / 1000))::int AS ended
     FROM phis.site_cdn_uploads`,
    [
      PhisCdnUploadStatusCode.Pending, PhisCdnUploadStatusCode.Uploading, PhisCdnUploadStatusCode.Hashing, lapseMs,
      PhisCdnUploadStatusCode.Published, olderThanMs,
    ],
  );
  return rows[0] ?? { expired: 0, stale: 0, ended: 0 };
}

/** A Site's key, for the prune job that walks uploads of every Site. */
export async function readSiteKey(db: Queryable, siteId: number): Promise<string | null> {
  const { rows } = await db.query<{ key: string }>(`SELECT key FROM phis.sites WHERE id = $1`, [siteId]);
  return rows[0]?.key ?? null;
}

/**
 * Core's count of minted addresses per Private file of a Site in `[since, until)` (`cdn:v1.grantCounts`):
 * `grants` the mints without the Resume bit, `subjects` the distinct subjects among them. Only files that
 * are Private and have such a mint in the window are answered; `keys` narrows to those keys.
 */
export async function countSiteCdnGrants(db: Queryable, input: {
  siteId: number;
  keys: readonly string[] | null;
  since: Date;
  until: Date;
}): Promise<{ key: string; grants: number; subjects: number }[]> {
  const { rows } = await db.query<{ key: string; grants: string; subjects: string }>(
    `SELECT f.object_key AS key,
            COUNT(*)::text AS grants,
            COUNT(DISTINCT g.subject)::text AS subjects
       FROM phis.site_cdn_grants g
       JOIN phis.site_cdn_files f ON f.id = g.file_id AND f.site_id = g.site_id
      WHERE g.site_id = $1
        AND g.minted_at >= $2 AND g.minted_at < $3
        AND (g.flags & ${PhisCdnMintFlag.Resume}) = 0
        AND (f.flags & ${PhisCdnFileFlags.Private}) <> 0
        AND ($4::text[] IS NULL OR f.object_key = ANY($4::text[]))
      GROUP BY f.object_key
      ORDER BY f.object_key`,
    [input.siteId, input.since, input.until, input.keys ? [...input.keys] : null],
  );
  return rows.map((row) => ({ key: row.key, grants: Number(row.grants), subjects: Number(row.subjects) }));
}

/**
 * Records one minted address (`cdn-deliver:v1`): Core's count of who was handed which file. False where the
 * nonce was taken on this Site already -- twelve random bytes, so in practice never; the caller mints again.
 */
export async function insertSiteCdnGrant(db: Queryable, input: {
  siteId: number;
  fileId: string | number;
  subject: string;
  addonId: string | null;
  nonce: string;
  flags: number;
  mintedAt: Date;
  expiresAt: Date;
}): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO phis.site_cdn_grants (site_id, file_id, subject, addon_id, nonce, flags, minted_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (site_id, nonce) DO NOTHING`,
    [input.siteId, input.fileId, input.subject, input.addonId, input.nonce, input.flags, input.mintedAt, input.expiresAt],
  );
  return rowCount === 1;
}

export type SiteCdnGrantRecord = {
  key: string;
  subject: string;
  addonId: string | null;
  nonce: string;
  flags: number;
  mintedAt: string;
  expiresAt: string;
};

/** The newest grants of a Site, of one key or all, for `phis cdn grants`: newest first, at most `limit`. */
export async function listSiteCdnGrants(db: Queryable, input: {
  siteId: number;
  key: string | null;
  since: Date | null;
  limit: number;
}): Promise<SiteCdnGrantRecord[]> {
  const { rows } = await db.query<{
    key: string; subject: string; addon_id: string | null; nonce: string; flags: number; minted_at: Date; expires_at: Date;
  }>(
    `SELECT f.object_key AS key, g.subject, g.addon_id, g.nonce, g.flags, g.minted_at, g.expires_at
       FROM phis.site_cdn_grants g
       JOIN phis.site_cdn_files f ON f.id = g.file_id AND f.site_id = g.site_id
      WHERE g.site_id = $1 AND ($2::text IS NULL OR f.object_key = $2) AND ($3::timestamptz IS NULL OR g.minted_at >= $3)
      ORDER BY g.minted_at DESC, g.id DESC
      LIMIT $4`,
    [input.siteId, input.key, input.since, input.limit],
  );
  return rows.map((row) => ({
    key: row.key,
    subject: row.subject,
    addonId: row.addon_id,
    nonce: row.nonce,
    flags: row.flags,
    mintedAt: new Date(row.minted_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  }));
}
