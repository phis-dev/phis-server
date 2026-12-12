import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { PHIS_SITE_IDENTITY_PREVIOUS_KEY_DAYS, type PhisSiteIdentityV1 } from "@phis/contracts/addon";

import { withPoolTransaction } from "../lib/db-transaction.ts";
import { decryptPhiSecret, encryptPhiSecret, type PhiSecretKeyring } from "../lib/secrets/crypto.ts";
import { phiSiteIdentityKeyAad } from "./server-secrets-store.mts";
import {
  buildPhisSiteIdentitySignedBytes,
  generatePhisSiteIdentityKeyPair,
  signPhisSiteIdentityBytes,
} from "../lib/site-identity.ts";

/**
 * The Site's own key pair (`site-identity:v1`), in `phis.site_identities` and `phis.site_identity_keys`.
 *
 * Made on first use rather than with the Site: a Site whose Add-ons never ask has no key, creating a Site
 * needs no secret key, and the Sites that existed before this table need no sweep -- the first `read`,
 * `sign` or `phis site identity show` makes it. Two first calls at once serialise on the identity row and
 * make one key.
 *
 * The private key is encrypted the way every server secret is (`src/lib/secrets/crypto.ts`, AES-256-GCM
 * under `secrets.encryptionKey`, the key version kept on the row, bound to its key id as additional
 * authenticated data so it cannot be moved to another key's row), so a database dump alone does not hold
 * it; a dump restored with the same runtime key is the same Site, by design. A rotation destroys the old
 * private key and keeps its public half readable as `previous` for `PHIS_SITE_IDENTITY_PREVIOUS_KEY_DAYS`.
 *
 * Plain `pg`, no `server-only`: the capability and the CLI share it, each with its own pool.
 */

type Db = Pick<PoolClient, "query">;
type Connectable = Pick<Pool, "connect" | "query">;

type KeyRow = {
  kid: string;
  public_key: Buffer;
  created_at: Date | string;
  retired_at: Date | string | null;
};

type IdentityRow = { site_uuid: string; created_at: Date | string };

function toIso(value: Date | string) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function presentKey(row: KeyRow) {
  return {
    publicKey: Buffer.from(row.public_key).toString("base64url"),
    kid: row.kid,
    algorithm: "ed25519" as const,
    createdAt: toIso(row.created_at),
  };
}

/** The identity as `read()` answers it, or null when the Site has none yet. Makes nothing. */
export async function readPhisSiteIdentityWithDb(db: Db, siteId: number): Promise<PhisSiteIdentityV1 | null> {
  const { rows: identities } = await db.query<IdentityRow>(
    `SELECT site_uuid, created_at FROM phis.site_identities WHERE site_id = $1`,
    [siteId],
  );
  const identity = identities[0];
  if (!identity) return null;
  const { rows } = await db.query<KeyRow>(
    `SELECT kid, public_key, created_at, retired_at
       FROM phis.site_identity_keys
      WHERE site_id = $1
        AND (retired_at IS NULL OR retired_at > NOW() - $2::int * INTERVAL '1 day')
      ORDER BY retired_at DESC NULLS FIRST, id DESC
      LIMIT 2`,
    [siteId, PHIS_SITE_IDENTITY_PREVIOUS_KEY_DAYS],
  );
  const current = rows.find((row) => row.retired_at == null);
  if (!current) return null;
  const previous = rows.find((row) => row.retired_at != null);
  return {
    siteUuid: identity.site_uuid,
    ...presentKey(current),
    previous: previous ? { ...presentKey(previous), retiredAt: toIso(previous.retired_at!) } : null,
  };
}

async function insertKey(client: Db, siteId: number, keyring: PhiSecretKeyring) {
  const pair = generatePhisSiteIdentityKeyPair();
  const cipher = encryptPhiSecret(pair.privateKeyPkcs8, keyring.current, phiSiteIdentityKeyAad(pair.kid));
  await client.query(
    `INSERT INTO phis.site_identity_keys (site_id, kid, public_key, key_version, ciphertext, iv, auth_tag)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [siteId, pair.kid, pair.publicKey, cipher.keyVersion, cipher.ciphertext, cipher.iv, cipher.authTag],
  );
  return pair.kid;
}

/** The identity row, made if missing, locked for the rest of the transaction. */
async function lockIdentity(client: Db, siteId: number) {
  await client.query(
    `INSERT INTO phis.site_identities (site_id, site_uuid) VALUES ($1, $2) ON CONFLICT (site_id) DO NOTHING`,
    [siteId, randomUUID()],
  );
  await client.query(`SELECT site_id FROM phis.site_identities WHERE site_id = $1 FOR UPDATE`, [siteId]);
}

/**
 * The identity, made on the first call. The encryption key is asked for only when a key pair has to be
 * made, so reading an existing identity works where the secret store is not configured.
 */
export async function ensurePhisSiteIdentityWithDb(
  pool: Connectable,
  siteId: number,
  readKeyring: () => PhiSecretKeyring,
): Promise<PhisSiteIdentityV1> {
  const existing = await readPhisSiteIdentityWithDb(pool, siteId);
  if (existing) return existing;
  const keyring = readKeyring();
  return withPoolTransaction(pool, async (client) => {
    await lockIdentity(client, siteId);
    const { rows } = await client.query(
      `SELECT 1 FROM phis.site_identity_keys WHERE site_id = $1 AND retired_at IS NULL`,
      [siteId],
    );
    if (rows.length === 0) {
      await insertKey(client, siteId, keyring);
    }
    return (await readPhisSiteIdentityWithDb(client, siteId))!;
  });
}

/**
 * Signs for one Add-on with the Site's current key, making the identity on the first call.
 *
 * Purpose and payload are checked before anything is read. The current key's row is read with its private
 * half in one statement, so a rotation running at the same moment yields either the old key or the new
 * one, each with its own `kid`, never a mixture.
 */
export async function signWithPhisSiteIdentityWithDb(
  pool: Connectable,
  input: { siteId: number; addonId: string; purpose: unknown; payload: unknown },
  readKeyring: () => PhiSecretKeyring,
) {
  const bytes = buildPhisSiteIdentitySignedBytes(input);
  await ensurePhisSiteIdentityWithDb(pool, input.siteId, readKeyring);
  const { rows } = await pool.query<{ kid: string; key_version: number; ciphertext: Buffer; iv: Buffer; auth_tag: Buffer }>(
    `SELECT kid, key_version, ciphertext, iv, auth_tag
       FROM phis.site_identity_keys
      WHERE site_id = $1 AND retired_at IS NULL`,
    [input.siteId],
  );
  const row = rows[0];
  if (!row) {
    throw new Error(`Site ${input.siteId} has no current identity key.`);
  }
  const privateKey = decryptPhiSecret(
    { ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag, keyVersion: row.key_version },
    readKeyring(),
    phiSiteIdentityKeyAad(row.kid),
  );
  return {
    signature: signPhisSiteIdentityBytes(privateKey, bytes).toString("base64url"),
    kid: row.kid,
    signedAt: new Date().toISOString(),
  };
}

/**
 * Replaces the Site's key: the current one is retired and its private half destroyed, a key retired
 * earlier is dropped, and a new key is made. A Site without an identity gets its first key. The Site's
 * UUID never changes.
 */
export async function rotatePhisSiteIdentityWithDb(
  pool: Connectable,
  siteId: number,
  keyring: PhiSecretKeyring,
): Promise<PhisSiteIdentityV1> {
  return withPoolTransaction(pool, async (client) => {
    await lockIdentity(client, siteId);
    await client.query(
      `DELETE FROM phis.site_identity_keys WHERE site_id = $1 AND retired_at IS NOT NULL`,
      [siteId],
    );
    await client.query(
      `UPDATE phis.site_identity_keys
          SET retired_at = NOW(), key_version = NULL, ciphertext = NULL, iv = NULL, auth_tag = NULL
        WHERE site_id = $1 AND retired_at IS NULL`,
      [siteId],
    );
    await insertKey(client, siteId, keyring);
    return (await readPhisSiteIdentityWithDb(client, siteId))!;
  });
}
