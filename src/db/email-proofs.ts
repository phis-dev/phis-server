import "server-only";

import type { PoolClient } from "pg";

import { getPool } from "@/lib/db";
import { decryptAuthTransactionPayload, encryptAuthTransactionPayload } from "@/lib/site-auth/transaction-crypto";

/*
 * `phis.email_proofs`: one row per confirmation code of `email-proof:v1` that was mailed. It is the state of
 * that code and its proof, and the ledger the limits count, which is why rows stay for a day. No account and
 * no address in clear: the digests come from `lib/email-proofs/service.ts`.
 */

/** Wrong tries a code takes; the column's CHECK holds the same number. */
export const PHI_EMAIL_PROOF_ATTEMPTS = 5;
/** `flags`: the mail did not go out. */
export const PHI_EMAIL_PROOF_FLAG_MAIL_FAILED = 1 << 0;

type Queryable = Pick<PoolClient, "query">;

export type PhiEmailProofSealedCode = { ciphertext: Buffer; iv: Buffer; authTag: Buffer };

export function sealPhiEmailProofCode(code: string): PhiEmailProofSealedCode {
  return encryptAuthTransactionPayload({ code });
}

export function openPhiEmailProofCode(sealed: PhiEmailProofSealedCode): string {
  const { code } = decryptAuthTransactionPayload(sealed);
  if (typeof code !== "string") throw new Error("Invalid e-mail proof code payload.");
  return code;
}

type CodeRow = { id: string; code_ciphertext: Buffer; code_iv: Buffer; code_auth_tag: Buffer };

function sealedOf(row: CodeRow): PhiEmailProofSealedCode {
  return { ciphertext: row.code_ciphertext, iv: row.code_iv, authTag: row.code_auth_tag };
}

/** Sends of one Site queue here until the transaction ends, so that the counts they read hold. */
export async function lockPhiEmailProofSite(client: Queryable, siteId: number) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`email-proof:${siteId}`]);
}

/** The slot's code that was not replaced, with how old it is by the database's clock. */
export async function readCurrentPhiEmailProof(db: Queryable, slot: Buffer) {
  const { rows } = await db.query<{ age_seconds: number; code_expires_at: Date; attempts: number; expired: boolean }>(
    `SELECT EXTRACT(EPOCH FROM (NOW() - created_at))::float8 AS age_seconds, code_expires_at, attempts,
            code_expires_at <= NOW() AS expired
       FROM phis.email_proofs WHERE slot_digest = $1 AND superseded_at IS NULL`,
    [slot],
  );
  const row = rows[0];
  return row
    ? { ageSeconds: row.age_seconds, codeExpiresAt: row.code_expires_at, attempts: row.attempts, expired: row.expired }
    : null;
}

export type PhiEmailProofCounts = {
  siteDay: number; siteFailedDay: number; addressDay: number; pairDay: number; clientDay: number; clientHour: number;
  siteOldest: Date | null; siteFailedOldest: Date | null; addressOldest: Date | null; pairOldest: Date | null; clientOldest: Date | null;
  clientHourOldest: Date | null;
};

/**
 * The Site's codes of the last 24 hours, counted every way a limit asks, in one query. A mail that did not go
 * out counts against the visitor and among the Site's failed ones, not against the address or the Site's mails.
 */
export async function countPhiEmailProofMails(
  db: Queryable,
  input: { siteId: number; address: Buffer; client: Buffer },
): Promise<PhiEmailProofCounts> {
  const mailed = `(flags & ${PHI_EMAIL_PROOF_FLAG_MAIL_FAILED}) = 0`;
  const { rows } = await db.query<{
    site_day: number; site_failed_day: number; address_day: number; pair_day: number; client_day: number;
    client_hour: number; site_oldest: Date | null; site_failed_oldest: Date | null; address_oldest: Date | null;
    pair_oldest: Date | null; client_oldest: Date | null; client_hour_oldest: Date | null;
  }>(
    `SELECT COUNT(*) FILTER (WHERE ${mailed})::int AS site_day,
            COUNT(*) FILTER (WHERE NOT ${mailed})::int AS site_failed_day,
            COUNT(*) FILTER (WHERE ${mailed} AND address_digest = $2)::int AS address_day,
            COUNT(*) FILTER (WHERE ${mailed} AND address_digest = $2 AND client_digest = $3)::int AS pair_day,
            COUNT(*) FILTER (WHERE client_digest = $3)::int AS client_day,
            COUNT(*) FILTER (WHERE client_digest = $3 AND created_at > NOW() - interval '1 hour')::int AS client_hour,
            MIN(created_at) FILTER (WHERE ${mailed}) AS site_oldest,
            MIN(created_at) FILTER (WHERE NOT ${mailed}) AS site_failed_oldest,
            MIN(created_at) FILTER (WHERE ${mailed} AND address_digest = $2) AS address_oldest,
            MIN(created_at) FILTER (WHERE ${mailed} AND address_digest = $2 AND client_digest = $3) AS pair_oldest,
            MIN(created_at) FILTER (WHERE client_digest = $3) AS client_oldest,
            MIN(created_at) FILTER (WHERE client_digest = $3 AND created_at > NOW() - interval '1 hour') AS client_hour_oldest
       FROM phis.email_proofs WHERE site_id = $1 AND created_at > NOW() - interval '24 hours'`,
    [input.siteId, input.address, input.client],
  );
  const row = rows[0]!;
  return {
    siteDay: row.site_day, siteFailedDay: row.site_failed_day, addressDay: row.address_day, pairDay: row.pair_day,
    clientDay: row.client_day, clientHour: row.client_hour, siteOldest: row.site_oldest,
    siteFailedOldest: row.site_failed_oldest, addressOldest: row.address_oldest, pairOldest: row.pair_oldest,
    clientOldest: row.client_oldest, clientHourOldest: row.client_hour_oldest,
  };
}

/** A new code in the slot; the one it takes the place of stays, with whatever proof it gave. */
export async function replacePhiEmailProof(client: Queryable, input: {
  id: string;
  siteId: number;
  addonId: string;
  purpose: string;
  slot: Buffer;
  address: Buffer;
  client: Buffer;
  code: PhiEmailProofSealedCode;
  ttlSeconds: number;
}) {
  await client.query(
    `UPDATE phis.email_proofs SET superseded_at = NOW() WHERE slot_digest = $1 AND superseded_at IS NULL`,
    [input.slot],
  );
  const { rows } = await client.query<{ code_expires_at: Date }>(
    `INSERT INTO phis.email_proofs (
       id, site_id, addon_id, purpose, slot_digest, address_digest, client_digest,
       code_ciphertext, code_iv, code_auth_tag, code_expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW() + make_interval(secs => $11))
     RETURNING code_expires_at`,
    [
      input.id, input.siteId, input.addonId, input.purpose, input.slot, input.address, input.client,
      input.code.ciphertext, input.code.iv, input.code.authTag, input.ttlSeconds,
    ],
  );
  return rows[0]!.code_expires_at;
}

/** Counts a try and answers the code to compare, or null where there is none left to try. */
export async function countPhiEmailProofTry(slot: Buffer) {
  const { rows } = await getPool().query<CodeRow>(
    `UPDATE phis.email_proofs SET attempts = attempts + 1
      WHERE slot_digest = $1 AND superseded_at IS NULL AND code_expires_at > NOW() AND attempts < $2
     RETURNING id, code_ciphertext, code_iv, code_auth_tag`,
    [slot, PHI_EMAIL_PROOF_ATTEMPTS],
  );
  return rows[0] ? { id: rows[0].id, code: sealedOf(rows[0]) } : null;
}

/** The end of the proof, which the first right code sets; null where the code was replaced or ran out meanwhile. */
export async function confirmPhiEmailProof(id: string, proofTtlSeconds: number) {
  const { rows } = await getPool().query<{ proof_expires_at: Date }>(
    `UPDATE phis.email_proofs
        SET confirmed_at = COALESCE(confirmed_at, NOW()),
            proof_expires_at = COALESCE(proof_expires_at, NOW() + make_interval(secs => $2))
      WHERE id = $1 AND superseded_at IS NULL AND code_expires_at > NOW()
     RETURNING proof_expires_at`,
    [id, proofTtlSeconds],
  );
  return rows[0]?.proof_expires_at ?? null;
}

/** The slot's rows whose proof still stands, replaced ones included. */
export async function listProvenPhiEmailProofs(slot: Buffer) {
  const { rows } = await getPool().query<{ id: string; confirmed_at: Date; proof_expires_at: Date }>(
    `SELECT id, confirmed_at, proof_expires_at FROM phis.email_proofs
      WHERE slot_digest = $1 AND proof_expires_at > NOW()`,
    [slot],
  );
  return rows.map((row) => ({ id: row.id, confirmedAt: row.confirmed_at, expiresAt: row.proof_expires_at }));
}

/** What the mail of a row is drawn from. `over`: expired, out of tries or replaced, so nothing is sent. */
export async function readPhiEmailProofForMail(id: string) {
  const { rows } = await getPool().query<CodeRow & { addon_id: string; purpose: string; over: boolean }>(
    `SELECT id, addon_id, purpose, code_ciphertext, code_iv, code_auth_tag,
            (code_expires_at <= NOW() OR superseded_at IS NOT NULL OR attempts >= $2) AS over
       FROM phis.email_proofs WHERE id = $1`,
    [id, PHI_EMAIL_PROOF_ATTEMPTS],
  );
  const row = rows[0];
  return row ? { addonId: row.addon_id, purpose: row.purpose, over: row.over, code: sealedOf(row) } : null;
}

/** A code whose mail did not go out: it is dead, holds no wait, and stays counted as a failed one. */
export async function failPhiEmailProof(id: string) {
  await getPool().query(
    `UPDATE phis.email_proofs SET flags = flags | $2, superseded_at = COALESCE(superseded_at, NOW()) WHERE id = $1`,
    [id, PHI_EMAIL_PROOF_FLAG_MAIL_FAILED],
  );
}

/** Older than the longest window a limit counts, and long past every code and proof. */
export async function prunePhiEmailProofs() {
  await getPool().query(`DELETE FROM phis.email_proofs WHERE created_at < NOW() - interval '24 hours'`);
}
