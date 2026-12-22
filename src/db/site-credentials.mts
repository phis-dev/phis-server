import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fchownSync, openSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

import type { PoolClient } from "pg";
import { isPhiPgError } from "../lib/helpers/pg-error.ts";

/**
 * A Site's transport keys (T1, `phis.site_credentials`): what a Site runtime proves itself with when it
 * calls Core on its own behalf.
 *
 * A key opens the Site's routes (`guardApiV1(request, { token: "site" })`) for the Site it was issued to and
 * for no other: the Site named by `x-phis-site-key` must be the key's. The operator's `api.internalToken`
 * opens the operator's routes only (`token: "operator"`) and none of a Site's, so a Site's files no longer
 * hold a key to every Site.
 *
 * Core keeps the SHA-256 of a key, never the key. The key exists once, in the file it was issued into
 * (`writePhisSiteCredentialFile`) -- by Core, or on the Site's host, which hands Core only the SHA-256
 * (`addPhisSiteCredentialHashWithDb`) -- and the Site's systemd unit hands the Site that file as a credential
 * (`LoadCredential=phis-site-credential:<file>`). Several keys of one Site may be active at once, so a
 * rotation overlaps: issue the next, restart the Site on it, revoke the previous.
 *
 * Plain `pg`, no `server-only`: the guard and the CLI share it, each with its own pool.
 */

type Db = Pick<PoolClient, "query">;

/** `phis.site_credentials.flags`. */
export const PhisSiteCredentialFlag = {
  /** Refused from now on. Never cleared: a revoked key is replaced, not restored. */
  Revoked: 1,
} as const;

export { PHIS_SITE_CREDENTIAL_FILE, PHIS_SITE_CREDENTIAL_NAME } from "../lib/site-credential-names.ts";

/** A key's prefix, so a leaked one is recognisable as what it is. */
const SECRET_PREFIX = "phisk_";

export const PHIS_SITE_CREDENTIAL_LABEL_MAX = 128;

export type PhisSiteCredentialView = {
  id: string;
  siteKey: string;
  label: string;
  flags: number;
  state: "active" | "revoked";
  createdAt: string;
  lastUsedAt: string | null;
};

type Row = {
  id: string;
  site_key: string;
  label: string;
  flags: number;
  created_at: string;
  last_used_at: string | null;
};

function toView(row: Row): PhisSiteCredentialView {
  return {
    id: row.id,
    siteKey: row.site_key,
    label: row.label,
    flags: row.flags,
    state: (row.flags & PhisSiteCredentialFlag.Revoked) !== 0 ? "revoked" : "active",
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

export function hashPhisSiteCredentialSecret(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

function readLabel(label: string | undefined) {
  const value = (label ?? "").trim();
  if (value.length > PHIS_SITE_CREDENTIAL_LABEL_MAX) {
    throw new Error(`--label takes at most ${PHIS_SITE_CREDENTIAL_LABEL_MAX} characters.`);
  }
  return value;
}

const SELECT = `SELECT c.id::text AS id, s.key AS site_key, c.label, c.flags,
                       c.created_at::text AS created_at, c.last_used_at::text AS last_used_at
                  FROM phis.site_credentials c
                  JOIN phis.sites s ON s.id = c.site_id`;

/** A new key: 32 random bytes, base64url, behind a prefix that says what it is. Nothing is stored. */
export function generatePhisSiteCredentialSecret() {
  return `${SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/**
 * `--sha256` of `phis site credential add`: the SHA-256 of a key as 64 hexadecimal digits, in either case.
 * Anything else is refused, so a hash of the wrong thing -- a file with a trailing newline hashed by
 * `sha256sum`, a base64 digest -- does not become a key nobody holds.
 */
export function parsePhisSiteCredentialSha256(value: string): Buffer {
  const hex = value.trim();
  if (!/^[0-9a-f]{64}$/iu.test(hex)) {
    throw new Error("--sha256 takes the key's SHA-256 as 64 hexadecimal digits.");
  }
  return Buffer.from(hex, "hex");
}

async function insertPhisSiteCredential(db: Db, input: { siteId: number; secretHash: Buffer; label?: string }) {
  const id = randomUUID();
  try {
    await db.query(
      `INSERT INTO phis.site_credentials (id, site_id, secret_hash, label) VALUES ($1::uuid, $2, $3, $4)`,
      [id, input.siteId, input.secretHash, readLabel(input.label)],
    );
  } catch (error) {
    // site_credentials_secret_hash_unique: the same key twice would open two Sites or name one key twice.
    if (isPhiPgError(error, "23505")) {
      throw new Error("A key with this SHA-256 is registered already; generate a new key.");
    }
    throw error;
  }
  const { rows } = await db.query<Row>(`${SELECT} WHERE c.id = $1::uuid`, [id]);
  return toView(rows[0]!);
}

/** A new key for the Site: the view, and the key itself, which nothing can read back afterwards. */
export async function issuePhisSiteCredentialWithDb(
  db: Db,
  input: { siteId: number; label?: string },
): Promise<{ credential: PhisSiteCredentialView; secret: string }> {
  const secret = generatePhisSiteCredentialSecret();
  const credential = await insertPhisSiteCredential(db, {
    siteId: input.siteId,
    secretHash: hashPhisSiteCredentialSecret(secret),
    label: input.label,
  });
  return { credential, secret };
}

/**
 * A key made elsewhere, registered by its SHA-256 alone (`phis site credential add --sha256`): the key was
 * generated on the Site's host and never travels; Core learns only what it stores anyway. Active at once,
 * like an issued key.
 */
export async function addPhisSiteCredentialHashWithDb(
  db: Db,
  input: { siteId: number; sha256: string; label?: string },
): Promise<PhisSiteCredentialView> {
  return insertPhisSiteCredential(db, {
    siteId: input.siteId,
    secretHash: parsePhisSiteCredentialSha256(input.sha256),
    label: input.label,
  });
}

export async function listPhisSiteCredentialsWithDb(db: Db, siteId: number): Promise<PhisSiteCredentialView[]> {
  const { rows } = await db.query<Row>(`${SELECT} WHERE c.site_id = $1 ORDER BY c.created_at, c.id`, [siteId]);
  return rows.map(toView);
}

/**
 * Revokes keys of the Site: the one named, or every active one but `keep` (`rotate --revoke-previous`).
 * Answers the keys this call revoked; one revoked before is not among them.
 */
export async function revokePhisSiteCredentialsWithDb(
  db: Db,
  input: { siteId: number } & ({ id: string } | { allBut: string }),
): Promise<PhisSiteCredentialView[]> {
  const byId = "id" in input;
  const { rows } = await db.query<{ id: string }>(
    `UPDATE phis.site_credentials
        SET flags = flags | $3
      WHERE site_id = $1 AND (flags & $3) = 0
        AND ${byId ? "id = $2::uuid" : "id <> $2::uuid"}
      RETURNING id::text AS id`,
    [input.siteId, byId ? input.id : input.allBut, PhisSiteCredentialFlag.Revoked],
  );
  if (rows.length === 0) return [];
  const revoked = await db.query<Row>(`${SELECT} WHERE c.id = ANY($1::uuid[]) ORDER BY c.created_at, c.id`, [rows.map((row) => row.id)]);
  return revoked.rows.map(toView);
}

/**
 * The active key of exactly the Site named, or null: another Site's key, a revoked one or none is refused alike.
 *
 * `siteKey: null` names no Site: the key is found as whichever Site's it is (`secret_hash` is unique), for a
 * request that is not Site-scoped -- a Site's global translations (`/api/v1/tr` without `x-phis-site-key`).
 */
export async function findPhisSiteCredentialWithDb(
  db: Db,
  input: { siteKey: string | null; secretHash: Buffer },
): Promise<{ id: string; siteId: number } | null> {
  const { rows } = await db.query<{ id: string; site_id: number }>(
    `SELECT c.id::text AS id, c.site_id
       FROM phis.site_credentials c
       JOIN phis.sites s ON s.id = c.site_id
      WHERE c.secret_hash = $1 AND ($2::text IS NULL OR s.key = $2::text) AND (c.flags & $3) = 0`,
    [input.secretHash, input.siteKey, PhisSiteCredentialFlag.Revoked],
  );
  const row = rows[0];
  return row ? { id: row.id, siteId: row.site_id } : null;
}

/** When the key was last seen, to within an hour: written only where the stored time is older than that. */
export async function notePhisSiteCredentialUseWithDb(db: Db, id: string) {
  await db.query(
    `UPDATE phis.site_credentials SET last_used_at = NOW()
      WHERE id = $1::uuid AND (last_used_at IS NULL OR last_used_at < NOW() - interval '1 hour')`,
    [id],
  );
}

/**
 * Writes a key into a file that did not exist (`wx`), mode 0600, the key alone without a newline -- the
 * one place it is ever written. Never standard output. `owner`, where given, receives the file (the
 * account the Site runs as, when root issues the key).
 */
export function writePhisSiteCredentialFile(file: string, secret: string, owner?: { uid: number; gid: number }) {
  const target = path.resolve(file);
  const descriptor = openSync(target, "wx", 0o600);
  let written = false;
  try {
    fchmodSync(descriptor, 0o600);
    if (owner) fchownSync(descriptor, owner.uid, owner.gid);
    writeSync(descriptor, Buffer.from(secret, "utf8"));
    written = true;
  } finally {
    closeSync(descriptor);
    if (!written) unlinkSync(target);
  }
  return target;
}
