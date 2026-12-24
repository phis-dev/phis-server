import "server-only";

import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import { getPool } from "@/lib/db";
import { decryptAuthTransactionPayload, encryptAuthTransactionPayload } from "@/lib/site-auth/transaction-crypto";

/* `phis.auth_email_codes`: the one live e-mail code of a session and purpose (AUTHENTICATION.md, "Email codes"). */

export const PHI_AUTH_EMAIL_CODE_PURPOSES = {
  signIn: 1,
  enrolment: 2,
  proof: 3,
} as const;

export type PhiAuthEmailCodePurpose =
  (typeof PHI_AUTH_EMAIL_CODE_PURPOSES)[keyof typeof PHI_AUTH_EMAIL_CODE_PURPOSES];

/** Wrong tries a code takes; the column's CHECK holds the same number. */
export const PHI_AUTH_EMAIL_CODE_ATTEMPTS = 5;

type Queryable = Pick<PoolClient, "query">;

export type PhiAuthEncryptedEmailCode = { ciphertext: Buffer; iv: Buffer; authTag: Buffer };

/** What a code is bound to beside its session and purpose: the address it was sent to. */
export type PhiAuthEmailCodeSecret = { code: string; address: string };

export function sealAuthEmailCode(secret: PhiAuthEmailCodeSecret): PhiAuthEncryptedEmailCode {
  return encryptAuthTransactionPayload(secret);
}

export function openAuthEmailCode(payload: PhiAuthEncryptedEmailCode): PhiAuthEmailCodeSecret {
  const { code, address } = decryptAuthTransactionPayload(payload);
  if (typeof code !== "string" || typeof address !== "string") {
    throw new Error("Invalid Auth email code payload.");
  }
  return { code, address };
}

type EmailCodeRow = {
  id: string;
  session_id: string;
  purpose: number;
  payload_ciphertext: Buffer;
  payload_iv: Buffer;
  payload_auth_tag: Buffer;
  attempts: number;
  created_at: Date;
  sent_at: Date | null;
  expires_at: Date;
  /** Seconds since the row was made and since its mail went out, and whether it has expired, by the database's clock. */
  age_seconds: number;
  sent_age_seconds: number | null;
  expired: boolean;
};

const COLUMNS = `id, session_id, purpose, payload_ciphertext, payload_iv, payload_auth_tag, attempts,
  created_at, sent_at, expires_at,
  EXTRACT(EPOCH FROM (NOW() - created_at))::float8 AS age_seconds,
  EXTRACT(EPOCH FROM (NOW() - sent_at))::float8 AS sent_age_seconds,
  expires_at <= NOW() AS expired`;

function toEmailCode(row: EmailCodeRow) {
  return {
    id: row.id,
    sessionId: row.session_id,
    purpose: row.purpose as PhiAuthEmailCodePurpose,
    payload: { ciphertext: row.payload_ciphertext, iv: row.payload_iv, authTag: row.payload_auth_tag },
    attempts: row.attempts,
    expiresAt: row.expires_at,
    sent: row.sent_at !== null,
    ageSeconds: row.age_seconds,
    sentAgeSeconds: row.sent_age_seconds,
    expired: row.expired,
  };
}

export type PhiAuthEmailCode = ReturnType<typeof toEmailCode>;

/** Holds every other writer of this session's code of this purpose off until the transaction ends. */
export async function lockAuthEmailCodeSlot(client: Queryable, sessionId: string, purpose: PhiAuthEmailCodePurpose) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`auth-email-code:${sessionId}:${purpose}`]);
}

export async function readAuthEmailCode(sessionId: string, purpose: PhiAuthEmailCodePurpose, db: Queryable = getPool()) {
  const { rows } = await db.query<EmailCodeRow>(
    `SELECT ${COLUMNS} FROM phis.auth_email_codes WHERE session_id = $1 AND purpose = $2`,
    [sessionId, purpose],
  );
  return rows[0] ? toEmailCode(rows[0]) : null;
}

export async function readAuthEmailCodeById(id: string) {
  const { rows } = await getPool().query<EmailCodeRow>(
    `SELECT ${COLUMNS} FROM phis.auth_email_codes WHERE id = $1`,
    [id],
  );
  return rows[0] ? toEmailCode(rows[0]) : null;
}

/**
 * A new code in the place of whatever the session had for this purpose. It has a new id, so the mail of the
 * replaced one finds nothing and is dropped. `expiresAt` is `ttlSeconds` from now, and no later than
 * `notAfter` where given.
 */
export async function replaceAuthEmailCode(client: Queryable, input: {
  sessionId: string;
  purpose: PhiAuthEmailCodePurpose;
  payload: PhiAuthEncryptedEmailCode;
  ttlSeconds: number;
  notAfter: Date | null;
}) {
  const { rows } = await client.query<EmailCodeRow>(
    `INSERT INTO phis.auth_email_codes (
       id, session_id, purpose, payload_ciphertext, payload_iv, payload_auth_tag, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, LEAST(NOW() + make_interval(secs => $7), $8::timestamptz))
     ON CONFLICT (session_id, purpose) DO UPDATE SET
       id = EXCLUDED.id,
       payload_ciphertext = EXCLUDED.payload_ciphertext,
       payload_iv = EXCLUDED.payload_iv,
       payload_auth_tag = EXCLUDED.payload_auth_tag,
       attempts = 0,
       created_at = NOW(),
       sent_at = NULL,
       expires_at = EXCLUDED.expires_at
     RETURNING ${COLUMNS}`,
    [
      randomUUID(),
      input.sessionId,
      input.purpose,
      input.payload.ciphertext,
      input.payload.iv,
      input.payload.authTag,
      input.ttlSeconds,
      input.notAfter,
    ],
  );
  return toEmailCode(rows[0]!);
}

/**
 * Counts a try and answers the code to compare, or null where there is none left to try. Counted before
 * the comparison, so parallel guesses cannot pass the limit.
 */
export async function countAuthEmailCodeTry(sessionId: string, purpose: PhiAuthEmailCodePurpose) {
  const { rows } = await getPool().query<EmailCodeRow>(
    `UPDATE phis.auth_email_codes SET attempts = attempts + 1
     WHERE session_id = $1 AND purpose = $2 AND expires_at > NOW() AND attempts < $3
     RETURNING ${COLUMNS}`,
    [sessionId, purpose, PHI_AUTH_EMAIL_CODE_ATTEMPTS],
  );
  return rows[0] ? toEmailCode(rows[0]) : null;
}

/** Spends a code: true only for the one request whose statement removed the row. */
export async function deleteAuthEmailCode(id: string, db: Queryable = getPool()) {
  const { rowCount } = await db.query(`DELETE FROM phis.auth_email_codes WHERE id = $1`, [id]);
  return (rowCount ?? 0) > 0;
}

export async function markAuthEmailCodeSent(id: string) {
  await getPool().query(`UPDATE phis.auth_email_codes SET sent_at = NOW() WHERE id = $1`, [id]);
}

/** A send that failed is no send in flight any more: the row is aged past that window. */
export async function markAuthEmailCodeSendFailed(id: string, inFlightSeconds: number) {
  await getPool().query(
    `UPDATE phis.auth_email_codes
     SET created_at = LEAST(created_at, NOW() - make_interval(secs => $2))
     WHERE id = $1 AND sent_at IS NULL`,
    [id, inFlightSeconds],
  );
}

export async function deleteExpiredAuthEmailCodes() {
  await getPool().query(`DELETE FROM phis.auth_email_codes WHERE expires_at <= NOW()`);
}
