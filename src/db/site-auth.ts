import "server-only";

import type { PoolClient } from "pg";

import { getPool, withTransaction } from "@/lib/db";
import {
  isPhiAuthStage,
  PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE,
  type PhiAuthFactorPolicy,
  type PhiAuthStage,
} from "@/lib/site-auth/contracts";
import {
  projectSiteAuthMethods,
  readSiteAuthConfigurationWithDb,
  updateSiteAuthConfigurationWithDb,
  withSiteAuthMethod,
  withSiteAuthProvider,
  type AuthProviderInstallation,
  type SiteAuthConfiguration,
  type SiteAuthMethod,
  type SiteAuthPolicy,
} from "@/db/site-auth-config.mts";

export {
  parseSiteAuthConfiguration,
  parseSiteAuthFactorPolicy,
  parseSiteAuthPasswordPolicy,
  parseSiteAuthRecoveryPolicy,
  parseSiteAuthSessionPolicy,
  type AuthProviderInstallation,
  type AuthProviderInstallationValidation,
  type SiteAuthMethod,
  type SiteAuthPolicy,
} from "@/db/site-auth-config.mts";

function getSiteAuthConfiguration(siteId: number) {
  return readSiteAuthConfigurationWithDb(getPool(), siteId);
}

function updateSiteAuthConfiguration(
  siteId: number,
  update: (current: SiteAuthConfiguration) => SiteAuthConfiguration,
) {
  return withTransaction((client) => updateSiteAuthConfigurationWithDb(client, siteId, update));
}

export async function getSiteAuthPolicy(siteId: number) {
  const config = await getSiteAuthConfiguration(siteId);
  return config ? { siteId, revision: config.revision, ...config.policy } : null;
}

export async function upsertSiteAuthPolicy(
  input: Omit<SiteAuthPolicy, "revision"> & { revision?: number },
) {
  const { siteId, revision: _revision, ...policy } = input;
  void _revision;
  const config = await updateSiteAuthConfiguration(siteId, (current) => ({ ...current, policy }));
  return { siteId, revision: config.revision, ...config.policy };
}

/**
 * The factor section in one write: the rule, the recovery switch and the second-factor switches change
 * together, so no sign-in between two writes sees half of it. `rules` is asked under the row lock, with the
 * policy in force, which the new one is derived from.
 */
export async function saveSiteAuthFactorSection(siteId: number, input: {
  factorPolicy: (current: PhiAuthFactorPolicy) => PhiAuthFactorPolicy;
  recoveryCodes: boolean;
  emailCode: boolean;
}) {
  await updateSiteAuthConfiguration(siteId, (current) => {
    const switched = (
      config: SiteAuthConfiguration,
      methodKey: "totp" | "email-otp",
      enabled: boolean,
      sortOrder: number,
      label: string,
    ) => {
      const stored = config.methods.find((method) => method.methodKey === methodKey && method.stage === "second-factor");
      return withSiteAuthMethod(config, {
        methodKey,
        stage: "second-factor",
        providerInstallationKey: null,
        enabled,
        sortOrder: stored?.sortOrder ?? sortOrder,
        presentation: stored?.presentation ?? { label },
      });
    };
    const next: SiteAuthConfiguration = {
      ...current,
      policy: {
        ...current.policy,
        factorPolicy: input.factorPolicy(current.policy.factorPolicy),
        recoveryPolicy: { recoveryCodes: input.recoveryCodes },
      },
    };
    // The authenticator app is on for every Site; only the e-mail code has a switch.
    return switched(switched(next, "totp", true, 10, "Authenticator app"), "email-otp", input.emailCode, 30, "Email code");
  });
}

export async function listSiteAuthMethods(siteId: number, stage?: PhiAuthStage) {
  const config = await getSiteAuthConfiguration(siteId);
  return config ? projectSiteAuthMethods(siteId, config, stage) : [];
}

/** The Site's password, session and recovery policies; a Site without a configuration has the defaults. */
export async function getSiteAuthLimits(siteId: number) {
  const config = await getSiteAuthConfiguration(siteId);
  return {
    passwordMinLength: config?.policy.passwordPolicy.minLength ?? PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE.default,
    recoveryCodes: config?.policy.recoveryPolicy.recoveryCodes ?? true,
  };
}

/**
 * The Site's auth policy and its methods from one read of the one row both live in.
 *
 * Asked for separately -- `getSiteAuthPolicy` beside `listSiteAuthMethods` -- the same row was read
 * twice, in the public auth manifest, the admin sections and every session reevaluation.
 */
export async function readSiteAuthSettings(siteId: number) {
  const config = await getSiteAuthConfiguration(siteId);
  return config
    ? { policy: { siteId, revision: config.revision, ...config.policy }, methods: projectSiteAuthMethods(siteId, config) }
    : { policy: null, methods: [] as SiteAuthMethod[] };
}

/**
 * Resolves one method row. With `providerInstallationKey` given (string or null) the match is
 * exact; without it, the first enabled row for the method key wins (sortOrder-first), falling back
 * to the first row — the single-installation shortcut used by provider-agnostic callers.
 */
export async function getSiteAuthMethod(
  siteId: number,
  methodKey: string,
  stage: PhiAuthStage,
  providerInstallationKey?: string | null,
) {
  return pickSiteAuthMethod(await listSiteAuthMethods(siteId, stage), methodKey, stage, providerInstallationKey);
}

/** `getSiteAuthMethod`'s choice, made from methods the caller already holds. */
export function pickSiteAuthMethod(
  methods: readonly SiteAuthMethod[],
  methodKey: string,
  stage: PhiAuthStage,
  providerInstallationKey?: string | null,
) {
  const candidates = methods.filter((method) => method.stage === stage && method.methodKey === methodKey);
  if (providerInstallationKey !== undefined) {
    return candidates.find((method) => method.providerInstallationKey === providerInstallationKey) ?? null;
  }
  return candidates.find((method) => method.enabled) ?? candidates[0] ?? null;
}

export async function upsertSiteAuthMethod(input: Omit<SiteAuthMethod, "provider">) {
  const { siteId, ...method } = input;
  await updateSiteAuthConfiguration(siteId, (current) => withSiteAuthMethod(current, method));
  return getSiteAuthMethod(input.siteId, input.methodKey, input.stage, input.providerInstallationKey);
}

/**
 * Removes one provider installation together with every method row coupled to it. The caller owns
 * the lockout guard; this function is pure removal.
 */
export async function deleteAuthProviderInstallation(siteId: number, installationKey: string) {
  await updateSiteAuthConfiguration(siteId, (current) => ({
    ...current,
    methods: current.methods.filter((method) => method.providerInstallationKey !== installationKey),
    providers: current.providers.filter((provider) => provider.installationKey !== installationKey),
  }));
}

/**
 * Counts the Site's member identities linked through each of the issuers. Identities hang off the issuer
 * (installations of the same provider share it), so the count is per issuer, scoped to users with
 * a membership on this Site. An issuer nobody is linked through is absent from the answer.
 */
export async function countSiteUserIdentitiesByIssuers(siteId: number, issuers: readonly string[]) {
  const { rows } = await getPool().query<{ issuer: string; count: string }>(
    `SELECT i.issuer, COUNT(*) AS count
     FROM phis.user_auth_identities i
     JOIN phis.user_site_memberships m ON m.user_id = i.user_id AND m.site_id = $1
     WHERE i.issuer = ANY($2::text[])
     GROUP BY i.issuer`,
    [siteId, issuers],
  );
  return new Map(rows.map((row) => [row.issuer, Number(row.count)]));
}

export async function listAuthProviderInstallations(siteId: number) {
  const config = await getSiteAuthConfiguration(siteId);
  return (config?.providers ?? [])
    .sort((left, right) => left.installationKey.localeCompare(right.installationKey))
    .map((provider) => ({ siteId, ...provider }));
}

export async function upsertAuthProviderInstallation(
  input: AuthProviderInstallation,
) {
  const { siteId, ...provider } = input;
  const config = await updateSiteAuthConfiguration(siteId, (current) => withSiteAuthProvider(current, provider));
  const stored = config.providers.find((entry) => entry.installationKey === provider.installationKey)!;
  return { siteId, ...stored };
}

export async function getUserIdByExternalIdentity(issuer: string, subject: string) {
  const pool = getPool();
  const { rows } = await pool.query<{ user_id: number }>(
    `SELECT user_id
     FROM phis.user_auth_identities
     WHERE issuer = $1 AND subject = $2
     LIMIT 1`,
    [issuer, subject],
  );
  return rows[0]?.user_id ?? null;
}

export async function linkExternalIdentity(input: {
  userId: number;
  issuer: string;
  subject: string;
  providerKey: string;
}, db?: Pick<PoolClient, "query">) {
  const pool = db ?? getPool();
  const { rows } = await pool.query<{ user_id: number }>(
    `INSERT INTO phis.user_auth_identities (user_id, issuer, subject, provider_key, last_used_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (issuer, subject) DO UPDATE
     SET last_used_at = NOW()
     WHERE phis.user_auth_identities.user_id = EXCLUDED.user_id
     RETURNING user_id`,
    [input.userId, input.issuer, input.subject, input.providerKey],
  );
  if (rows[0]?.user_id !== input.userId) {
    throw new Error("IDENTITY_CONFLICT");
  }
}

export async function listUserAuthIdentities(userId: number, db?: Pick<PoolClient, "query">) {
  const { rows } = await (db ?? getPool()).query<{
    id: number;
    provider_key: string;
    issuer: string;
    created_at: string | Date;
    last_used_at: string | Date | null;
  }>(
    `SELECT id, provider_key, issuer, created_at, last_used_at
     FROM phis.user_auth_identities
     WHERE user_id = $1
     ORDER BY provider_key, id`,
    [userId],
  );
  return rows.map((row) => ({
    id: row.id,
    providerKey: row.provider_key,
    issuer: row.issuer,
    createdAt: new Date(row.created_at).toISOString(),
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
  }));
}

export type AuthTransactionRecord = {
  id: string;
  siteId: number;
  providerInstallationKey: string | null;
  userId: number | null;
  methodKey: string;
  stage: PhiAuthStage;
  stateHash: Buffer;
  nonceHash: Buffer | null;
  payloadCiphertext: Buffer;
  payloadIv: Buffer;
  payloadAuthTag: Buffer;
  nextPath: string;
  expiresAt: string;
  consumedAt: string | null;
};

type AuthTransactionRow = {
  id: string;
  site_id: number;
  provider_installation_key: string | null;
  user_id: number | null;
  method_key: string;
  stage: string;
  state_hash: Buffer;
  nonce_hash: Buffer | null;
  payload_ciphertext: Buffer;
  payload_iv: Buffer;
  payload_auth_tag: Buffer;
  next_path: string;
  expires_at: string;
  consumed_at: string | null;
};

function mapTransaction(row: AuthTransactionRow): AuthTransactionRecord {
  if (!isPhiAuthStage(row.stage)) {
    throw new Error(`Invalid Auth transaction stage ${row.stage}.`);
  }
  return {
    id: row.id,
    siteId: row.site_id,
    providerInstallationKey: row.provider_installation_key,
    userId: row.user_id,
    methodKey: row.method_key,
    stage: row.stage,
    stateHash: row.state_hash,
    nonceHash: row.nonce_hash,
    payloadCiphertext: row.payload_ciphertext,
    payloadIv: row.payload_iv,
    payloadAuthTag: row.payload_auth_tag,
    nextPath: row.next_path,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
  };
}

export async function createAuthTransaction(input: AuthTransactionRecord) {
  const pool = getPool();
  await pool.query(
    `INSERT INTO phis.auth_transactions (
       id, site_id, provider_installation_key, user_id, method_key, stage,
       state_hash, nonce_hash, payload_ciphertext, payload_iv, payload_auth_tag,
       next_path, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      input.id,
      input.siteId,
      input.providerInstallationKey,
      input.userId,
      input.methodKey,
      input.stage,
      input.stateHash,
      input.nonceHash,
      input.payloadCiphertext,
      input.payloadIv,
      input.payloadAuthTag,
      input.nextPath,
      input.expiresAt,
    ],
  );
}

export async function consumeAuthTransaction(siteId: number, stateHash: Buffer) {
  const pool = getPool();
  const { rows } = await pool.query<AuthTransactionRow>(
    `UPDATE phis.auth_transactions
     SET consumed_at = NOW()
     WHERE site_id = $1
       AND state_hash = $2
       AND consumed_at IS NULL
       AND expires_at > NOW()
     RETURNING id, site_id, provider_installation_key, user_id, method_key, stage,
               state_hash, nonce_hash, payload_ciphertext, payload_iv, payload_auth_tag,
               next_path, expires_at, consumed_at`,
    [siteId, stateHash],
  );
  return rows[0] ? mapTransaction(rows[0]) : null;
}

export async function deleteExpiredAuthTransactions() {
  await getPool().query(
    `DELETE FROM phis.auth_transactions
     WHERE expires_at < NOW() OR consumed_at < NOW() - INTERVAL '1 day'`,
  );
}
