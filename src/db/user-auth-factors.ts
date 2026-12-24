import "server-only";

import { randomBytes, randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import { deleteAuthEmailCode } from "@/db/auth-email-codes";
import { getSiteAuthLimits } from "@/db/site-auth";
import { getPool, withTransaction } from "@/lib/db";
import { sha256Hex } from "@/lib/auth";
import {
  decryptAuthTransactionPayload,
  encryptAuthTransactionPayload,
} from "@/lib/site-auth/transaction-crypto";
import { createTotpSecret, resolveTotpCodeStep } from "@/lib/site-auth/totp";
import {
  PHI_AUTH_SECOND_FACTOR_METHOD_KEYS,
  type PhiAuthSecondFactorMethodKey,
} from "@/lib/site-auth/contracts";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { toPhiIsoString } from "@/lib/helpers/timestamp";

export const PHI_AUTH_FACTOR_TYPES = {
  passkey: 1,
  totp: 2,
  recoveryCode: 3,
  emailCode: 4,
} as const;

type FactorRow = {
  id: string;
  factor_type: number;
  label: string | null;
  secret_ciphertext: Buffer | null;
  secret_iv: Buffer | null;
  secret_auth_tag: Buffer | null;
  confirmed_at: string | Date | null;
  created_at: string | Date;
  last_used_at: string | Date | null;
};

function readSecret(row: FactorRow) {
  if (!row.secret_ciphertext || !row.secret_iv || !row.secret_auth_tag) {
    throw new Error("AUTH_FACTOR_SECRET_MISSING");
  }
  const payload = decryptAuthTransactionPayload({
    ciphertext: row.secret_ciphertext,
    iv: row.secret_iv,
    authTag: row.secret_auth_tag,
  });
  if (typeof payload.secretHex !== "string" || !/^[a-f0-9]{40}$/i.test(payload.secretHex)) {
    throw new Error("AUTH_FACTOR_SECRET_INVALID");
  }
  return Buffer.from(payload.secretHex, "hex");
}

export async function listUserAuthFactors(userId: number, siteId: number, db?: Pick<PoolClient, "query">) {
  const { rows } = await (db ?? getPool()).query<FactorRow>(
    `SELECT id, factor_type, label, secret_ciphertext, secret_iv, secret_auth_tag,
            confirmed_at, created_at, last_used_at
     FROM phis.user_auth_factors
     WHERE user_id = $1 AND site_id = $2
     ORDER BY created_at, id`,
    [userId, siteId],
  );
  return rows.map((row) => ({
    id: row.id,
    type: row.factor_type,
    label: row.label,
    confirmedAt: toPhiIsoString(row.confirmed_at),
    createdAt: toPhiIsoString(row.created_at),
    lastUsedAt: toPhiIsoString(row.last_used_at),
  }));
}

/**
 * The second-factor methods this person can be challenged with on this Site: `totp` for a confirmed
 * authenticator app, `passkey` for a passkey registered for the host the Site answers on now, `email-otp`
 * where the e-mail code is turned on. A passkey of a host the Site has left cannot answer a challenge, so it
 * does not count. Which of them a sign-in asks is `usableSecondFactorMethodKeys`.
 */
export async function listConfirmedSecondFactorMethodKeys(
  userId: number,
  siteId: number,
  client: Pick<PoolClient, "query"> = getPool(),
) {
  const { rows } = await client.query<{ factor_type: number; rp_id: string | null; public_base_url: string }>(
    `SELECT factor.factor_type, factor.factor_data->>'rpId' AS rp_id, site.public_base_url
     FROM phis.user_auth_factors AS factor
     JOIN phis.sites AS site ON site.id = factor.site_id
     WHERE factor.user_id = $1 AND factor.site_id = $2 AND factor.factor_type IN ($3, $4, $5)
       AND factor.confirmed_at IS NOT NULL`,
    [userId, siteId, PHI_AUTH_FACTOR_TYPES.passkey, PHI_AUTH_FACTOR_TYPES.totp, PHI_AUTH_FACTOR_TYPES.emailCode],
  );
  const keys = new Set<PhiAuthSecondFactorMethodKey>();
  for (const row of rows) {
    if (row.factor_type === PHI_AUTH_FACTOR_TYPES.totp) {
      keys.add("totp");
    } else if (row.factor_type === PHI_AUTH_FACTOR_TYPES.emailCode) {
      keys.add("email-otp");
    } else if (row.rp_id === resolvePasskeyRelyingParty(row.public_base_url).rpId) {
      keys.add("passkey");
    }
  }
  return PHI_AUTH_SECOND_FACTOR_METHOD_KEYS.filter((key) => keys.has(key));
}

/**
 * The confirmed authenticator apps and passkeys of this person on the session's Site, each with whether it
 * was confirmed before that session began (`confirmed_at` against the session's `created_at`, the moment
 * the sign-in presented its credential). A step-up takes only those.
 */
export async function listStepUpFactors(input: { userId: number; siteId: number; sessionId: string }) {
  const { rows } = await getPool().query<{ id: string; factor_type: number; rp_id: string | null; predates: boolean }>(
    `SELECT factor.id, factor.factor_type, factor.factor_data->>'rpId' AS rp_id,
            factor.confirmed_at < session.created_at AS predates
     FROM phis.user_auth_factors AS factor
     JOIN phis.user_sessions AS session
       ON session.id = $3::uuid AND session.user_id = factor.user_id AND session.site_id = factor.site_id
     WHERE factor.user_id = $1 AND factor.site_id = $2 AND factor.factor_type IN ($4, $5)
       AND factor.confirmed_at IS NOT NULL`,
    [input.userId, input.siteId, input.sessionId, PHI_AUTH_FACTOR_TYPES.passkey, PHI_AUTH_FACTOR_TYPES.totp],
  );
  return rows.map((row) => ({ id: row.id, type: row.factor_type, rpId: row.rp_id, predatesSession: row.predates }));
}

/** Whether the account holds a passkey on any Site of this Core: the password is the account's, not one Site's. */
export async function hasAccountPasskey(userId: number) {
  const { rows } = await getPool().query<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM phis.user_auth_factors
       WHERE user_id = $1 AND factor_type = $2 AND confirmed_at IS NOT NULL
     ) AS found`,
    [userId, PHI_AUTH_FACTOR_TYPES.passkey],
  );
  return rows[0]?.found === true;
}

export async function createPendingTotpFactor(input: {
  userId: number;
  siteId: number;
  label?: string | null;
}) {
  const pool = getPool();
  await pool.query(
    `DELETE FROM phis.user_auth_factors
     WHERE user_id = $1 AND site_id = $2 AND factor_type = $3 AND confirmed_at IS NULL`,
    [input.userId, input.siteId, PHI_AUTH_FACTOR_TYPES.totp],
  );
  const id = randomUUID();
  const generated = createTotpSecret();
  const encrypted = encryptAuthTransactionPayload({ secretHex: generated.secret.toString("hex") });
  await pool.query(
    `INSERT INTO phis.user_auth_factors (
       id, user_id, site_id, factor_type, secret_ciphertext, secret_iv, secret_auth_tag, label
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      input.userId,
      input.siteId,
      PHI_AUTH_FACTOR_TYPES.totp,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.authTag,
      input.label?.trim() || "Authenticator app",
    ],
  );
  return { id, manualKey: generated.manualKey };
}

export async function confirmPendingTotpFactor(input: {
  factorId: string;
  userId: number;
  siteId: number;
  code: unknown;
}) {
  const { recoveryCodes: issuesCodes } = await getSiteAuthLimits(input.siteId);
  return withTransaction(async (client) => {
    const { rows } = await client.query<FactorRow>(
      `SELECT id, factor_type, label, secret_ciphertext, secret_iv, secret_auth_tag,
              confirmed_at, created_at, last_used_at
       FROM phis.user_auth_factors
       WHERE id = $1 AND user_id = $2 AND site_id = $3 AND factor_type = $4
       FOR UPDATE`,
      [input.factorId, input.userId, input.siteId, PHI_AUTH_FACTOR_TYPES.totp],
    );
    const factor = rows[0];
    const step = !factor || factor.confirmed_at ? null : resolveTotpCodeStep(readSecret(factor), input.code);
    if (step === null) {
      return null;
    }
    // The confirming code is spent like a sign-in code, so it cannot answer a challenge as well.
    await client.query(
      `UPDATE phis.user_auth_factors
       SET confirmed_at = NOW(), updated_at = NOW(), last_used_at = NOW(),
           factor_data = factor_data || jsonb_build_object('lastUsedStep', $2::bigint)
       WHERE id = $1`,
      [factor.id, step],
    );
    const recoveryCodes = issuesCodes ? await replaceRecoveryCodes(client, input.userId, input.siteId) : null;
    return { factorId: factor.id, recoveryCodes };
  });
}

/** How many codes a set holds; each has its position in the set, 1 to this. */
export const PHI_RECOVERY_CODE_SET_SIZE = 10;

function normalizeRecoveryCode(code: string) {
  return code.replace(/[^A-Z0-9]/gi, "").toUpperCase();
}

/**
 * A new set of ten recovery codes for this person on this Site, replacing every code there was -- used and
 * unused alike -- inside the caller's transaction. Each code is stored as its hash with its position in
 * the set (`factor_data.position`, 1 to 10); the codes are returned in that order, to be shown once and
 * numbered, so a printed list and the status `readRecoveryCodeStatus` gives later name a code alike.
 *
 * The person's membership row is locked first: two replacements racing each other (a regeneration and a
 * confirmed authenticator app) then run one after the other, and the second set replaces the first whole.
 */
export async function replaceRecoveryCodes(client: Pick<PoolClient, "query">, userId: number, siteId: number) {
  await client.query(
    `SELECT 1 FROM phis.user_site_memberships WHERE user_id = $1 AND site_id = $2 FOR UPDATE`,
    [userId, siteId],
  );
  await client.query(
    `DELETE FROM phis.user_auth_factors
     WHERE user_id = $1 AND site_id = $2 AND factor_type = $3`,
    [userId, siteId, PHI_AUTH_FACTOR_TYPES.recoveryCode],
  );
  const recoveryCodes = Array.from({ length: PHI_RECOVERY_CODE_SET_SIZE }, () => {
    const raw = randomBytes(5).toString("hex").toUpperCase();
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  await client.query(
    `INSERT INTO phis.user_auth_factors (
       id, user_id, site_id, factor_type, factor_key, factor_data, label, confirmed_at
     )
     SELECT code.id, $1, $2, $3, decode(code.key_hex, 'hex'),
            jsonb_build_object('position', code.position), $7, NOW()
     FROM unnest($4::uuid[], $5::text[], $6::int[]) AS code(id, key_hex, position)`,
    [
      userId,
      siteId,
      PHI_AUTH_FACTOR_TYPES.recoveryCode,
      recoveryCodes.map(() => randomUUID()),
      recoveryCodes.map((code) => sha256Hex(normalizeRecoveryCode(code))),
      recoveryCodes.map((_, index) => index + 1),
      "Recovery code",
    ],
  );
  return recoveryCodes;
}

/**
 * A new set of recovery codes for a person who has a second factor to recover: a confirmed authenticator
 * app, a passkey of the Site's current host or the e-mail code. Every earlier code stops working in the same transaction.
 * `null` where the person has no such factor -- codes stand in for a second factor and are nothing without one.
 */
export async function regenerateRecoveryCodes(input: { userId: number; siteId: number }) {
  return withTransaction(async (client) => {
    const methodKeys = await listConfirmedSecondFactorMethodKeys(input.userId, input.siteId, client);
    if (methodKeys.length === 0) return null;
    return replaceRecoveryCodes(client, input.userId, input.siteId);
  });
}

export type PhiRecoveryCodeStatus = {
  /** The codes of the current set. */
  total: number;
  /** Those not used yet. */
  remaining: number;
  /** The used ones by their position in the set, in that order, with when each was used. */
  used: { position: number; usedAt: string }[];
};

/**
 * What is left of this person's recovery codes on this Site, never the codes: `null` where they have none.
 */
export async function readRecoveryCodeStatus(userId: number, siteId: number): Promise<PhiRecoveryCodeStatus | null> {
  const { rows } = await getPool().query<{ position: number; consumed_at: string | Date | null }>(
    `SELECT (factor_data->>'position')::int AS position, consumed_at
     FROM phis.user_auth_factors
     WHERE user_id = $1 AND site_id = $2 AND factor_type = $3
     ORDER BY (factor_data->>'position')::int`,
    [userId, siteId, PHI_AUTH_FACTOR_TYPES.recoveryCode],
  );
  if (rows.length === 0) return null;
  const used = rows.flatMap((row) => {
    const usedAt = toPhiIsoString(row.consumed_at);
    return usedAt ? [{ position: row.position, usedAt }] : [];
  });
  return { total: rows.length, remaining: rows.length - used.length, used };
}

export async function verifyConfirmedTotpFactor(input: {
  userId: number;
  siteId: number;
  code: unknown;
  /** Judge the code against these factors alone. */
  factorIds?: readonly string[];
  /** The moment the code is judged at; a test stages a race at a time of its choosing. */
  now?: number;
}) {
  const { rows } = await getPool().query<FactorRow>(
    `SELECT id, factor_type, label, secret_ciphertext, secret_iv, secret_auth_tag,
            confirmed_at, created_at, last_used_at
     FROM phis.user_auth_factors
     WHERE user_id = $1 AND site_id = $2 AND factor_type = $3 AND confirmed_at IS NOT NULL`,
    [input.userId, input.siteId, PHI_AUTH_FACTOR_TYPES.totp],
  );
  for (const row of rows) {
    if (input.factorIds && !input.factorIds.includes(row.id)) continue;
    const step = resolveTotpCodeStep(readSecret(row), input.code, input.now);
    if (step === null) continue;
    /*
     * A code is spent by the step it belongs to, and the spending is the statement: the update lands
     * only where this step is later than the last one accepted, so the same code cannot be taken twice
     * -- not within the ninety seconds the window keeps it valid, and not by two requests racing for it.
     * The step sits in `factor_data`, which the row already carries for what a factor knows about
     * itself; `last_used_at` alone could not say which of three valid steps was the one used.
     */
    const { rowCount } = await getPool().query(
      `UPDATE phis.user_auth_factors
          SET last_used_at = NOW(),
              updated_at = NOW(),
              factor_data = factor_data || jsonb_build_object('lastUsedStep', $2::bigint)
        WHERE id = $1
          AND COALESCE((factor_data->>'lastUsedStep')::bigint, -1) < $2::bigint`,
      [row.id, step],
    );
    return (rowCount ?? 0) > 0;
  }
  return false;
}

export async function consumeRecoveryCode(input: {
  userId: number;
  siteId: number;
  code: unknown;
}) {
  const code = typeof input.code === "string" ? normalizeRecoveryCode(input.code) : "";
  if (!/^[A-F0-9]{10}$/.test(code)) return false;
  const { rowCount } = await getPool().query(
    `UPDATE phis.user_auth_factors
     SET consumed_at = NOW(), last_used_at = NOW(), updated_at = NOW()
     WHERE user_id = $1 AND site_id = $2 AND factor_type = $3
       AND factor_key = decode($4, 'hex') AND consumed_at IS NULL`,
    [input.userId, input.siteId, PHI_AUTH_FACTOR_TYPES.recoveryCode, sha256Hex(code)],
  );
  return (rowCount ?? 0) > 0;
}
/**
 * Turns the e-mail code on for a person who typed a code that was sent to their address: the code is spent,
 * the factor stored and, where the account has no unused recovery code, a set issued -- one transaction.
 * `null` where another request spent the code first.
 */
export async function confirmEmailCodeFactor(input: { codeId: string; userId: number; siteId: number }) {
  const { recoveryCodes: issuesCodes } = await getSiteAuthLimits(input.siteId);
  return withTransaction(async (client) => {
    // Locked first, as for every write of recovery codes (`replaceRecoveryCodes`).
    await client.query(
      `SELECT 1 FROM phis.user_site_memberships WHERE user_id = $1 AND site_id = $2 FOR UPDATE`,
      [input.userId, input.siteId],
    );
    if (!(await deleteAuthEmailCode(input.codeId, client))) return null;
    const { rowCount } = await client.query(
      `INSERT INTO phis.user_auth_factors (id, user_id, site_id, factor_type, label, confirmed_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
       ON CONFLICT DO NOTHING`,
      [randomUUID(), input.userId, input.siteId, PHI_AUTH_FACTOR_TYPES.emailCode, "Email code"],
    );
    let recoveryCodes: string[] | null = null;
    if ((rowCount ?? 0) > 0 && issuesCodes) {
      const { rows } = await client.query<{ unused: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM phis.user_auth_factors
           WHERE user_id = $1 AND site_id = $2 AND factor_type = $3 AND consumed_at IS NULL
         ) AS unused`,
        [input.userId, input.siteId, PHI_AUTH_FACTOR_TYPES.recoveryCode],
      );
      if (!rows[0]?.unused) recoveryCodes = await replaceRecoveryCodes(client, input.userId, input.siteId);
    }
    return { added: (rowCount ?? 0) > 0, recoveryCodes };
  });
}

/** Marks the e-mail factor as used, after one of its codes answered a sign-in. */
export async function recordEmailCodeFactorUse(userId: number, siteId: number) {
  await getPool().query(
    `UPDATE phis.user_auth_factors SET last_used_at = NOW(), updated_at = NOW()
     WHERE user_id = $1 AND site_id = $2 AND factor_type = $3`,
    [userId, siteId, PHI_AUTH_FACTOR_TYPES.emailCode],
  );
}

export async function deleteUserAuthFactor(input: {
  factorId: string;
  userId: number;
  siteId: number;
}, db?: Pick<PoolClient, "query">) {
  const { rowCount } = await (db ?? getPool()).query(
    `DELETE FROM phis.user_auth_factors
     WHERE id = $1 AND user_id = $2 AND site_id = $3 AND factor_type IN ($4, $5, $6)`,
    [
      input.factorId,
      input.userId,
      input.siteId,
      PHI_AUTH_FACTOR_TYPES.passkey,
      PHI_AUTH_FACTOR_TYPES.totp,
      PHI_AUTH_FACTOR_TYPES.emailCode,
    ],
  );
  return (rowCount ?? 0) > 0;
}
