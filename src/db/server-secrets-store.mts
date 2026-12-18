import type { PoolClient } from "pg";

import {
  decryptPhiSecret,
  encryptPhiSecret,
  type PhiSecretCipherRecord,
  type PhiSecretEncryptionKey,
  type PhiSecretKeyring,
} from "../lib/secrets/crypto.ts";
import { isPhiSecretReference, parsePhiSecretReference } from "../lib/secrets/reference.ts";

type DbQueryable = Pick<PoolClient, "query">;

export type PhisSecretRecord = {
  reference: string;
  siteId: number | null;
  addonId: string | null;
  keyVersion: number;
  createdAt: string;
  updatedAt: string;
};

type SecretRow = {
  reference: string;
  site_id: number | null;
  addon_id: string | null;
  key_version: number;
  ciphertext: Buffer;
  iv: Buffer;
  auth_tag: Buffer;
  created_at: Date | string;
  updated_at: Date | string;
};

function toIso(value: Date | string) {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toRecord(row: SecretRow): PhisSecretRecord {
  return {
    reference: row.reference,
    siteId: row.site_id,
    addonId: row.addon_id,
    keyVersion: row.key_version,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function toCipher(row: SecretRow): PhiSecretCipherRecord {
  return {
    ciphertext: row.ciphertext,
    iv: row.iv,
    authTag: row.auth_tag,
    keyVersion: row.key_version,
  };
}

/**
 * Writes one secret, replacing whatever was there.
 *
 * The owner columns are derived from the reference rather than passed alongside it, so the row cannot
 * disagree with the name it is stored under -- and deleting a Site or an Add-on takes its secrets with
 * it through the foreign keys rather than through a sweep somebody has to remember to run. The value is
 * sealed with the current key and the reference as additional authenticated data, so the ciphertext reads
 * back under this reference and no other.
 */
export async function writePhisSecretWithDb(
  db: DbQueryable,
  input: {
    reference: string;
    value: string;
    key: PhiSecretEncryptionKey;
    siteId?: number | null;
  },
): Promise<PhisSecretRecord> {
  const identity = parsePhiSecretReference(input.reference);
  if (!identity) {
    throw new Error(`"${input.reference}" is not a valid secret reference.`);
  }
  if (identity.siteKey != null && input.siteId == null) {
    throw new Error(`Secret ${input.reference} names a Site but no Site id was resolved for it.`);
  }
  if (identity.siteKey == null && input.siteId != null) {
    throw new Error(`Secret ${input.reference} names no Site but a Site id was given.`);
  }
  if (!input.value) {
    throw new Error("Refusing to store an empty secret.");
  }

  const cipher = encryptPhiSecret(input.value, input.key, input.reference);
  const { rows } = await db.query<SecretRow>(
    `INSERT INTO phis.server_secrets (
       reference, site_id, addon_id, key_version, ciphertext, iv, auth_tag
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (reference) DO UPDATE
     SET site_id = EXCLUDED.site_id,
         addon_id = EXCLUDED.addon_id,
         key_version = EXCLUDED.key_version,
         ciphertext = EXCLUDED.ciphertext,
         iv = EXCLUDED.iv,
         auth_tag = EXCLUDED.auth_tag,
         updated_at = NOW()
     RETURNING reference, site_id, addon_id, key_version, ciphertext, iv, auth_tag, created_at, updated_at`,
    [
      input.reference,
      input.siteId ?? null,
      identity.owner.kind === "addon" ? identity.owner.addonId : null,
      cipher.keyVersion,
      cipher.ciphertext,
      cipher.iv,
      cipher.authTag,
    ],
  );
  return toRecord(rows[0]!);
}

/**
 * Stores one secret only where none exists: the insert loses to a value that is already there or that
 * appears meanwhile, and answers false then. For a value Core makes itself (`PhisAddonSecretFlag.Generated`),
 * which must never replace what an operator or a concurrent run stored.
 */
export async function createPhisSecretIfAbsentWithDb(
  db: DbQueryable,
  input: { reference: string; value: string; key: PhiSecretEncryptionKey; siteId?: number | null },
): Promise<boolean> {
  const identity = parsePhiSecretReference(input.reference);
  if (!identity) {
    throw new Error(`"${input.reference}" is not a valid secret reference.`);
  }
  if ((identity.siteKey != null) !== (input.siteId != null)) {
    throw new Error(`Secret ${input.reference} and its Site id disagree.`);
  }
  if (!input.value) {
    throw new Error("Refusing to store an empty secret.");
  }
  const cipher = encryptPhiSecret(input.value, input.key, input.reference);
  const { rowCount } = await db.query(
    `INSERT INTO phis.server_secrets (reference, site_id, addon_id, key_version, ciphertext, iv, auth_tag)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (reference) DO NOTHING`,
    [
      input.reference,
      input.siteId ?? null,
      identity.owner.kind === "addon" ? identity.owner.addonId : null,
      cipher.keyVersion,
      cipher.ciphertext,
      cipher.iv,
      cipher.authTag,
    ],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Reads one secret, or null when there is none.
 *
 * A row that cannot be decrypted throws rather than answering null: a missing secret and an unreadable
 * one call for different operator action, and collapsing them would let a rotated-away key look like a
 * configuration that was never done.
 */
export async function readPhisSecretWithDb(
  db: DbQueryable,
  reference: string,
  keyring: PhiSecretKeyring,
): Promise<string | null> {
  if (!isPhiSecretReference(reference)) return null;
  const { rows } = await db.query<SecretRow>(
    `SELECT reference, site_id, addon_id, key_version, ciphertext, iv, auth_tag, created_at, updated_at
     FROM phis.server_secrets
     WHERE reference = $1
     LIMIT 1`,
    [reference],
  );
  const row = rows[0];
  if (!row) return null;
  return decryptPhiSecret(toCipher(row), keyring, row.reference);
}

/**
 * Which of these secrets exist, in one query and without decrypting any.
 *
 * The public Auth manifest asks whether a provider is configured, not what its secret is; asking one
 * question per provider on a hot public endpoint would decrypt for an answer that never needed a
 * plaintext.
 */
export async function hasPhisSecretsWithDb(db: DbQueryable, references: string[]) {
  const candidates = references.filter((reference) => isPhiSecretReference(reference));
  if (candidates.length === 0) {
    return new Set<string>();
  }
  const { rows } = await db.query<{ reference: string }>(
    `SELECT reference FROM phis.server_secrets WHERE reference = ANY($1::text[])`,
    [candidates],
  );
  return new Set(rows.map((row) => row.reference));
}

export async function deletePhisSecretWithDb(db: DbQueryable, reference: string) {
  const { rowCount } = await db.query(
    `DELETE FROM phis.server_secrets WHERE reference = $1`,
    [reference],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Lists what exists without ever returning a value.
 *
 * This is the inventory an operator needs to see what is configured, and it is deliberately incapable
 * of leaking: no ciphertext leaves, so no caller can be tempted to decrypt outside the resolver.
 */
export async function listPhisSecretsWithDb(db: DbQueryable, filter?: {
  siteId?: number | null;
  addonId?: string | null;
}): Promise<PhisSecretRecord[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (filter?.siteId !== undefined) {
    if (filter.siteId === null) {
      conditions.push("site_id IS NULL");
    } else {
      params.push(filter.siteId);
      conditions.push(`site_id = $${params.length}`);
    }
  }
  if (filter?.addonId !== undefined) {
    if (filter.addonId === null) {
      conditions.push("addon_id IS NULL");
    } else {
      params.push(filter.addonId);
      conditions.push(`addon_id = $${params.length}`);
    }
  }
  const { rows } = await db.query<SecretRow>(
    `SELECT reference, site_id, addon_id, key_version, ciphertext, iv, auth_tag, created_at, updated_at
     FROM phis.server_secrets
     ${conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""}
     ORDER BY reference ASC`,
    params,
  );
  return rows.map(toRecord);
}

/** Rows a reencrypt moves at most per transaction. */
export const PHI_SECRET_REENCRYPT_BATCH_DEFAULT = 200;

/** The AAD a Site identity's private key is sealed with: its key id, which names its public half. */
export function phiSiteIdentityKeyAad(kid: string) {
  return `site-identity-key:${kid}`;
}

/**
 * How many sealed values are under a key version below the current one, per place and version: what
 * `phis secret reencrypt` still has to move, and what keeps an operator from dropping `previousKeys`.
 */
export async function countPhisSecretsBelowKeyVersionWithDb(
  db: DbQueryable,
  currentVersion: number,
  options: { siteIds?: readonly number[] } = {},
) {
  const { rows } = await db.query<{ place: "server_secrets" | "site_identity_keys"; key_version: number; count: string }>(
    `SELECT 'server_secrets' AS place, key_version, COUNT(*)::text AS count
       FROM phis.server_secrets WHERE key_version < $1 AND ($2::smallint[] IS NULL OR site_id = ANY($2::smallint[]))
      GROUP BY key_version
     UNION ALL
     SELECT 'site_identity_keys' AS place, key_version, COUNT(*)::text AS count
       FROM phis.site_identity_keys WHERE key_version IS NOT NULL AND key_version < $1
        AND ($2::smallint[] IS NULL OR site_id = ANY($2::smallint[]))
      GROUP BY key_version
     ORDER BY 1, 2`,
    [currentVersion, options.siteIds ? [...options.siteIds] : null],
  );
  return rows.map((row) => ({ place: row.place, keyVersion: row.key_version, count: Number(row.count) }));
}

type Transactional = { connect(): Promise<Pick<PoolClient, "query" | "release">> };

/**
 * Re-seals every value under a key version below the current one with the current key, in batches of
 * `batchSize`, each its own transaction whose rows are locked `FOR UPDATE SKIP LOCKED` -- so two runs, or a
 * run beside a writer, never seal one row twice and never wait on each other. A value that does not
 * decrypt is left where it is and counted, never written over: the operator sets it again. Rows of version
 * 1 are read without AAD and come out bound to their place, which is how an installation from before
 * release 0.14 reaches the one format.
 *
 * Answers what moved and what could not be read, by place.
 */
export async function reencryptPhisSecretsWithDb(
  pool: Transactional,
  keyring: PhiSecretKeyring,
  options: {
    batchSize?: number;
    signal?: AbortSignal;
    /** Only these Sites' values; the operator's run walks everything. */
    siteIds?: readonly number[];
  } = {},
) {
  const siteIds = options.siteIds ? [...options.siteIds] : null;
  const batchSize = Math.max(1, Math.min(options.batchSize ?? PHI_SECRET_REENCRYPT_BATCH_DEFAULT, 5000));
  const current = keyring.current;
  const result = { secrets: 0, identityKeys: 0, unreadable: [] as string[] };
  const skipped: string[] = [];
  const skippedKeys: number[] = [];
  const inBatch = async (work: (client: Pick<PoolClient, "query">) => Promise<number>) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const moved = await work(client);
      await client.query("COMMIT");
      return moved;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  };
  for (;;) {
    if (options.signal?.aborted) return result;
    const seen = await inBatch(async (client) => {
      const { rows } = await client.query<SecretRow>(
        `SELECT reference, site_id, addon_id, key_version, ciphertext, iv, auth_tag, created_at, updated_at
           FROM phis.server_secrets
          WHERE key_version < $1 AND reference <> ALL($2::text[])
            AND ($4::smallint[] IS NULL OR site_id = ANY($4::smallint[]))
          ORDER BY reference
          LIMIT $3
          FOR UPDATE SKIP LOCKED`,
        [current.version, skipped, batchSize, siteIds],
      );
      for (const row of rows) {
        let value: string;
        try {
          value = decryptPhiSecret(toCipher(row), keyring, row.reference);
        } catch {
          skipped.push(row.reference);
          result.unreadable.push(row.reference);
          continue;
        }
        const sealed = encryptPhiSecret(value, current, row.reference);
        await client.query(
          `UPDATE phis.server_secrets
              SET key_version = $2, ciphertext = $3, iv = $4, auth_tag = $5
            WHERE reference = $1 AND key_version = $6`,
          [row.reference, sealed.keyVersion, sealed.ciphertext, sealed.iv, sealed.authTag, row.key_version],
        );
        result.secrets += 1;
      }
      return rows.length;
    });
    if (seen === 0) break;
  }
  for (;;) {
    if (options.signal?.aborted) return result;
    const seen = await inBatch(async (client) => {
      const { rows } = await client.query<{ id: number; kid: string; key_version: number; ciphertext: Buffer; iv: Buffer; auth_tag: Buffer }>(
        `SELECT id, kid, key_version, ciphertext, iv, auth_tag
           FROM phis.site_identity_keys
          WHERE key_version IS NOT NULL AND key_version < $1 AND id <> ALL($2::int[])
            AND ($4::smallint[] IS NULL OR site_id = ANY($4::smallint[]))
          ORDER BY id
          LIMIT $3
          FOR UPDATE SKIP LOCKED`,
        [current.version, skippedKeys, batchSize, siteIds],
      );
      for (const row of rows) {
        const aad = phiSiteIdentityKeyAad(row.kid);
        let value: string;
        try {
          value = decryptPhiSecret({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag, keyVersion: row.key_version }, keyring, aad);
        } catch {
          skippedKeys.push(row.id);
          result.unreadable.push(`site identity key ${row.kid}`);
          continue;
        }
        const sealed = encryptPhiSecret(value, current, aad);
        await client.query(
          `UPDATE phis.site_identity_keys
              SET key_version = $2, ciphertext = $3, iv = $4, auth_tag = $5
            WHERE id = $1 AND key_version = $6`,
          [row.id, sealed.keyVersion, sealed.ciphertext, sealed.iv, sealed.authTag, row.key_version],
        );
        result.identityKeys += 1;
      }
      return rows.length;
    });
    if (seen === 0) break;
  }
  return result;
}
