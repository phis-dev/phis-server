import "server-only";

import type { NextRequest } from "next/server";

import type { PoolClient } from "pg";

import { getPool } from "@/lib/db";
import { USER_ACCOUNT_FLAG_DISABLED, USER_ACCOUNT_FLAG_MUST_CHANGE_PASSWORD } from "@/lib/user-flags";
import { USER_SITE_FLAG_DISABLED } from "@/lib/user-site-flags";
import {
  PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE,
  PHI_AUTH_SESSION_STATES,
  isPhiAuthSessionState,
  readPhiFactorDemand,
  type PhiAuthSessionState,
} from "@/lib/site-auth/contracts";
import {
  buildSessionExpiresAt,
  createSessionId,
  FACTOR_CHALLENGE_TTL_SECONDS,
  createSessionSecret,
  parseSessionCookieValue,
  SESSION_COOKIE_NAME,
  sha256Bytes,
  verifySecretHash,
} from "@/lib/auth";
import { toPhiIsoString } from "@/lib/helpers/timestamp";
import { summarizeUserAgent } from "@/lib/site-auth/user-agent-summary";
import { phiPrepared } from "@/lib/db-prepared";
import { phiEffectiveCoreRoleFlagsSql } from "@/db/ladder-grants.mts";
import { parseSiteAuthFactorPolicy } from "@/db/site-auth-config.mts";

export type UserSessionRecord = {
  id: string;
  user_id: number;
  site_id: number;
  session_secret_hash: Buffer;
  authenticated_at: string | Date;
  assurance_level: number;
  auth_state: number;
  auth_policy_revision: number;
  auth_method_keys: string[];
  next_path: string;
  expires_at: string | Date;
  last_seen_at: string | Date;
  created_at: string | Date;
  revoked_at: string | Date | null;
  ip_address: string | null;
  user_agent: string | null;
  account_flags?: number;
  user_site_flags?: number;
  core_role_flags?: number;
  current_policy_revision?: number;
  /** `policy.factorPolicy` of the Site's auth configuration, where the read joins it. */
  factor_policy?: unknown;
};

// Only this file writes the column, from the same list; a state it cannot read is a broken row. Reading
// it as `complete` would hand a half-finished login a full session.
function readSessionAuthState(value: unknown) {
  if (!isPhiAuthSessionState(value)) {
    throw new Error(`Unknown session auth_state ${String(value)}.`);
  }
  return value;
}

export function mapSessionRow(row: UserSessionRecord) {
  return {
    id: row.id,
    userId: row.user_id,
    siteId: row.site_id,
    sessionSecretHash: row.session_secret_hash,
    authenticatedAt: toPhiIsoString(row.authenticated_at),
    assuranceLevel: row.assurance_level,
    authState: readSessionAuthState(row.auth_state),
    authPolicyRevision: row.auth_policy_revision,
    authMethodKeys: row.auth_method_keys,
    nextPath: row.next_path,
    expiresAt: toPhiIsoString(row.expires_at),
    lastSeenAt: toPhiIsoString(row.last_seen_at),
    createdAt: toPhiIsoString(row.created_at),
    revokedAt: toPhiIsoString(row.revoked_at),
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    accountFlags: row.account_flags ?? 0,
    siteFlags: row.user_site_flags ?? 0,
    coreRoleFlags: row.core_role_flags ?? 0,
    currentPolicyRevision: row.current_policy_revision ?? row.auth_policy_revision,
    // The date of the person's own audience: a date for staff must not excuse a customer.
    factorGraceUntil: row.factor_policy === undefined
      ? null
      : readPhiFactorDemand(parseSiteAuthFactorPolicy(row.factor_policy), row.core_role_flags ?? 0).graceUntil,
  };
}

export async function createUserSession(input: {
  userId: number;
  siteId: number;
  assuranceLevel?: number;
  authState?: PhiAuthSessionState;
  authPolicyRevision?: number;
  authMethodKeys: string[];
  /** The Site's session lifetime (`sessionPolicy.lifetimeDays`); a new Site's where not named. */
  lifetimeDays?: number;
  nextPath?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** The browser's `phis_device` id; null where there is none, and then the session never matches one. */
  deviceId?: string | null;
}) {
  const sessionId = createSessionId();
  const sessionSecret = createSessionSecret();
  const expiresAt = buildSessionExpiresAt(input.lifetimeDays ?? PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE.default);
  const pool = getPool();

  await pool.query(
    `INSERT INTO phis.user_sessions (
       id,
       user_id,
       site_id,
       session_secret_hash,
       authenticated_at,
       assurance_level,
       auth_state,
       auth_policy_revision,
       auth_method_keys,
       next_path,
       expires_at,
       ip_address,
       user_agent,
       device_id
     )
     VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7, $8::varchar(64)[], $9, $10, $11, $12, $13)`,
    [
      sessionId,
      input.userId,
      input.siteId,
      sha256Bytes(sessionSecret),
      input.assuranceLevel ?? 1,
      input.authState ?? PHI_AUTH_SESSION_STATES.complete,
      input.authPolicyRevision ?? 1,
      input.authMethodKeys,
      input.nextPath ?? "/",
      expiresAt.toISOString(),
      input.ipAddress ?? null,
      input.userAgent ?? null,
      input.deviceId ?? null,
    ],
  );

  return {
    id: sessionId,
    secret: sessionSecret,
    expiresAt,
  };
}

export async function deleteExpiredUserSessions(retentionDays = 30) {
  const normalizedRetentionDays = Math.max(0, Math.trunc(retentionDays) || 0);
  const pool = getPool();
  await pool.query(
    `DELETE FROM phis.user_sessions
     WHERE expires_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [normalizedRetentionDays],
  );
}

/**
 * The session row with what its checks need from the account, the membership, the Core role and the
 * Site's auth policy. Shared with the request-actor read (`site-request-actor.ts`), which adds the rest
 * of the authorization to the same statement; one projection means the two cannot answer differently.
 */
export const PHI_SESSION_ROW_COLUMNS = `session.id,
            session.user_id,
            session.site_id,
            session.session_secret_hash,
            session.authenticated_at,
            session.assurance_level,
            session.auth_state,
            session.auth_policy_revision,
            session.auth_method_keys,
            session.next_path,
            session.expires_at,
            session.last_seen_at,
            session.created_at,
            session.revoked_at,
            host(session.ip_address) AS ip_address,
            session.user_agent,
            account.flags AS account_flags,
            membership.user_site_flags,
            ${phiEffectiveCoreRoleFlagsSql("session.site_id", "session.user_id")} AS core_role_flags,
            auth_config.policy_revision AS current_policy_revision,
            auth_config.config->'policy'->'factorPolicy' AS factor_policy`;

export const PHI_SESSION_ROW_FROM = `phis.user_sessions AS session
     JOIN phis.user_accounts AS account
       ON account.id = session.user_id
     JOIN phis.user_site_memberships AS membership
       ON membership.user_id = session.user_id
      AND membership.site_id = session.site_id
     JOIN phis.site_auth_config AS auth_config
       ON auth_config.site_id = session.site_id`;

export async function getSessionById(sessionId: string) {
  const pool = getPool();
  const { rows } = await pool.query<UserSessionRecord>(phiPrepared(
    `SELECT ${PHI_SESSION_ROW_COLUMNS}
     FROM ${PHI_SESSION_ROW_FROM}
     WHERE session.id = $1
     LIMIT 1`,
    [sessionId],
  ));

  const row = rows[0];
  return row ? mapSessionRow(row) : null;
}

/**
 * The sessions of one account on one Site, newest first, revoked and expired ones included: the login
 * history, which the Site Admin and the Site Maintainer read (`GET /api/site/admin/users?historyUserId=`).
 * The account itself is shown only its live ones (`listLiveUserSessionsForSite`).
 */
export async function listUserSessionsForSite(userId: number, siteId: number, limit = 25) {
  return selectUserSessionsForSite(userId, siteId, limit, false);
}

/**
 * The sessions of one account on one Site that still count, newest first: neither revoked nor expired,
 * nor a second-factor challenge that lapsed (`hasFactorChallengeLapsed`). This is what the account itself
 * is shown (`GET /api/v1/auth/account/security`), each one something it can still sign out; the history
 * of past logins is not the account's to read (owner, 2026-11-26).
 */
/** All of them: a session the account cannot see is one it cannot end by itself. */
export async function listLiveUserSessionsForSite(userId: number, siteId: number) {
  return selectUserSessionsForSite(userId, siteId, null, true);
}

async function selectUserSessionsForSite(userId: number, siteId: number, limit: number | null, liveOnly: boolean) {
  // `LIMIT NULL` is no limit.
  const normalizedLimit = limit === null ? null : Math.max(1, Math.min(100, Math.trunc(limit) || 25));
  const pool = getPool();
  const liveCondition = liveOnly
    ? `
       AND revoked_at IS NULL
       AND expires_at > NOW()
       AND NOT (
         auth_state = $4
         AND (authenticated_at IS NULL OR authenticated_at <= NOW() - ($5::int * INTERVAL '1 second'))
       )`
    : "";
  const { rows } = await pool.query<UserSessionRecord>(
    `SELECT id,
            user_id,
            site_id,
            session_secret_hash,
            authenticated_at,
            assurance_level,
            auth_state,
            auth_policy_revision,
            auth_method_keys,
            next_path,
            expires_at,
            last_seen_at,
            created_at,
            revoked_at,
            host(ip_address) AS ip_address,
            user_agent
     FROM phis.user_sessions
     WHERE user_id = $1
       AND site_id = $2${liveCondition}
     ORDER BY created_at DESC, id DESC
     LIMIT $3`,
    liveOnly
      ? [userId, siteId, normalizedLimit, PHI_AUTH_SESSION_STATES.factorChallengeRequired, FACTOR_CHALLENGE_TTL_SECONDS]
      : [userId, siteId, normalizedLimit],
  );

  return rows.map((row) => ({
    id: row.id,
    createdAt: toPhiIsoString(row.created_at),
    lastSeenAt: toPhiIsoString(row.last_seen_at),
    expiresAt: toPhiIsoString(row.expires_at),
    revokedAt: toPhiIsoString(row.revoked_at),
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    // The short form of the User-Agent, beside it rather than instead of it.
    ...summarizeUserAgent(row.user_agent),
    // How the session was signed in, in the order the methods were used: `["password", "totp"]`,
    // `["passkey"]`, `["google"]`.
    authMethodKeys: row.auth_method_keys,
  }));
}

/**
 * A session waiting for its second factor lapses long before its cookie does.
 *
 * `authenticated_at` is when the wait began: stamped when the password was accepted, and again when a
 * policy change sends a signed-in session back to the challenge (`updateUserSessionAuthState`).
 */
export function hasFactorChallengeLapsed(
  session: { authState: PhiAuthSessionState; authenticatedAt: string | null },
  now = Date.now(),
) {
  if (session.authState !== PHI_AUTH_SESSION_STATES.factorChallengeRequired) {
    return false;
  }
  return !session.authenticatedAt ||
    new Date(session.authenticatedAt).getTime() + FACTOR_CHALLENGE_TTL_SECONDS * 1000 <= now;
}

export type SessionAcceptOptions = {
  allowDisabled?: boolean;
  allowIncomplete?: boolean;
  allowPasswordChangeRequired?: boolean;
};

/** The session cookie this request carries, parsed; null where there is none or it is malformed. */
export function readSessionCookie(request: NextRequest) {
  return parseSessionCookieValue(request.cookies.get(SESSION_COOKIE_NAME)?.value ?? null);
}

export async function getSessionFromRequest(
  request: NextRequest,
  expectedSiteId?: number,
  options: SessionAcceptOptions = {},
) {
  const parsed = readSessionCookie(request);
  if (!parsed) {
    return null;
  }
  return acceptSession(await getSessionById(parsed.sessionId), parsed, expectedSiteId, options);
}

/**
 * Whether this request's cookie is that of a sign-in that waited for its second factor longer than it is
 * held. Asked where `getSessionFromRequest` found none, so that the holder of that sign-in -- the secret is
 * checked -- can be told it lapsed. It is known for as long as the row is kept
 * (`deleteExpiredUserSessions`); a revoked one is not.
 */
export async function hasLapsedSignInFromRequest(request: NextRequest, expectedSiteId: number) {
  const parsed = readSessionCookie(request);
  if (!parsed) {
    return false;
  }
  const session = await getSessionById(parsed.sessionId);
  return Boolean(
    session &&
    !session.revokedAt &&
    session.siteId === expectedSiteId &&
    hasFactorChallengeLapsed(session) &&
    verifySecretHash(parsed.sessionSecret, session.sessionSecretHash),
  );
}

/**
 * The language the signed-in account chose, or null: the session and the account it joins anyway, without
 * the authorization the request actor reads. Null too where the request carries no session that counts.
 */
export async function getSessionPreferredLocale(
  request: NextRequest,
  expectedSiteId: number,
  options: SessionAcceptOptions = {},
) {
  const parsed = readSessionCookie(request);
  if (!parsed) {
    return null;
  }
  const { rows } = await getPool().query<UserSessionRecord & { preferred_locale: string | null }>(phiPrepared(
    `SELECT ${PHI_SESSION_ROW_COLUMNS},
            account.preferred_locale
     FROM ${PHI_SESSION_ROW_FROM}
     WHERE session.id = $1
     LIMIT 1`,
    [parsed.sessionId],
  ));
  const row = rows[0];
  if (!row) {
    return null;
  }
  const session = await acceptSession(mapSessionRow(row), parsed, expectedSiteId, options);
  return session ? row.preferred_locale : null;
}

/**
 * Every check a session row has to pass before it counts, for whichever read fetched it.
 *
 * `getSessionFromRequest` reads the row alone; the request-actor read fetches it together with the
 * authorization. Both hand it here, so a check added once applies to both.
 */
export async function acceptSession(
  session: ReturnType<typeof mapSessionRow> | null,
  parsed: NonNullable<ReturnType<typeof readSessionCookie>>,
  expectedSiteId: number | undefined,
  options: SessionAcceptOptions,
) {
  if (!session || session.revokedAt) {
    return null;
  }

  if (!session.expiresAt || new Date(session.expiresAt).getTime() <= Date.now()) {
    return null;
  }

  if (expectedSiteId && session.siteId !== expectedSiteId) {
    return null;
  }

  if (hasFactorChallengeLapsed(session)) {
    return null;
  }

  if (!verifySecretHash(parsed.sessionSecret, session.sessionSecretHash)) {
    return null;
  }

  if (
    !options.allowDisabled &&
    ((session.accountFlags & USER_ACCOUNT_FLAG_DISABLED) !== 0 ||
      (session.siteFlags & USER_SITE_FLAG_DISABLED) !== 0)
  ) {
    return null;
  }

  /*
   * An account an administrator told to change its password is signed in for that and nothing else:
   * the viewer read that shows the change, the change itself, the sign-in workflow and logout ask for
   * it by name, and every other reader sees no session.
   */
  if (
    !options.allowPasswordChangeRequired &&
    (session.accountFlags & USER_ACCOUNT_FLAG_MUST_CHANGE_PASSWORD) !== 0
  ) {
    return null;
  }

  if (!options.allowIncomplete) {
    if (session.authState !== PHI_AUTH_SESSION_STATES.complete) {
      return null;
    }
    // While the factor deadline is ahead every complete session stays complete, so the settings need not be read.
    const graceRunning = session.factorGraceUntil !== null && new Date(session.factorGraceUntil).getTime() > Date.now();
    if (!graceRunning && session.currentPolicyRevision > session.authPolicyRevision) {
      const nextState = await import("@/lib/site-auth/assurance")
        .then(({ reevaluateCompleteSession }) => reevaluateCompleteSession({
          sessionId: session.id,
          siteId: session.siteId,
          userId: session.userId,
          coreRoleFlags: session.coreRoleFlags,
          authMethodKeys: session.authMethodKeys,
          authPolicyRevision: session.authPolicyRevision,
        }));
      if (nextState !== PHI_AUTH_SESSION_STATES.complete) {
        return null;
      }
    }
  }

  return session;
}

export async function updateUserSessionAuthState(input: {
  sessionId: string;
  authState: PhiAuthSessionState;
  authPolicyRevision: number;
  assuranceLevel?: number;
  authMethodKey?: string;
}) {
  const pool = getPool();
  await pool.query(
    `UPDATE phis.user_sessions
     SET auth_state = $2::smallint,
         auth_policy_revision = $3,
         assurance_level = COALESCE($4, assurance_level),
         auth_method_keys = CASE
           WHEN $5::varchar IS NULL OR $5::varchar = ANY(auth_method_keys) THEN auth_method_keys
           ELSE array_append(auth_method_keys, $5::varchar)
         END,
         -- Completing a sign-in stamps it; entering the challenge stamps it too, because that is when the
         -- challenge window starts (getSessionFromRequest).
         authenticated_at = CASE
           WHEN $2::smallint = 3 THEN NOW()
           WHEN $2::smallint = 2 AND auth_state <> 2 THEN NOW()
           ELSE authenticated_at
         END,
         last_seen_at = NOW()
     WHERE id = $1`,
    [
      input.sessionId,
      input.authState,
      input.authPolicyRevision,
      input.assuranceLevel ?? null,
      input.authMethodKey ?? null,
    ],
  );
}

export async function revokeSession(sessionId: string) {
  const pool = getPool();
  await pool.query(
    `UPDATE phis.user_sessions
     SET revoked_at = NOW()
     WHERE id = $1`,
    [sessionId],
  );
}

export async function revokeUserSessionForSite(input: {
  sessionId: string;
  userId: number;
  siteId: number;
}) {
  const { rowCount } = await getPool().query(
    `UPDATE phis.user_sessions
     SET revoked_at = NOW()
     WHERE id = $1
       AND user_id = $2
       AND site_id = $3
       AND revoked_at IS NULL`,
    [input.sessionId, input.userId, input.siteId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * How stale `last_seen_at` may get before a request writes it again.
 *
 * It answers "last seen" in the session lists, where minutes are the finest anybody reads. Written on
 * every request it was an UPDATE on every signed-in page view and every guarded API call.
 */
const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export async function touchSession(session: { id: string; lastSeenAt: string | null }, now = Date.now()) {
  if (session.lastSeenAt && now - new Date(session.lastSeenAt).getTime() < SESSION_TOUCH_INTERVAL_MS) {
    return;
  }
  await getPool().query(phiPrepared(
    `UPDATE phis.user_sessions
     SET last_seen_at = NOW()
     WHERE id = $1`,
    [session.id],
  ));
}

/**
 * Every open session of this account, optionally sparing the one that asked.
 *
 * A new password is what somebody is told to set when they think another person is signed in as them,
 * and that advice does nothing unless the sessions fall with it: a stolen cookie outlives a password
 * change otherwise, and the intruder never has to know the new one.
 *
 * `exceptSessionId` is who is doing the changing. They proved the old password a moment ago, so there is
 * nothing left to establish and no reason to throw them out of the page they are standing on. Left out
 * where there is nobody to spare -- a password reset arrives through a mail link, with every session on
 * the account belonging to before.
 *
 * Account-wide rather than per Site, because a password is the account's and not one Site's.
 *
 * `$2` is cast to `uuid`, the column's own type. Cast to `text` it compared a uuid with a text and
 * Postgres has no such operator -- `42883`, raised on every call, spared session or not. The callers
 * had already stored the new password by then, so the change went through and the sessions it was
 * meant to end stayed open: the one outcome the paragraph above says must not happen. The id that
 * arrives here has passed `parseSessionCookieValue`, which admits nothing but a uuid.
 */
export async function revokeUserSessions(
  userId: number,
  options: { exceptSessionId?: string } = {},
) {
  const pool = getPool();
  const exceptSessionId = options.exceptSessionId ?? null;
  // The account's member tokens fall with its sessions, every one of them: none is "the one asking".
  await pool.query(
    `WITH tokens AS (
       UPDATE phis.user_site_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL
     )
     UPDATE phis.user_sessions
     SET revoked_at = NOW()
     WHERE user_id = $1
       AND revoked_at IS NULL
       AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userId, exceptSessionId],
  );
}

/**
 * The other live sessions of the same user on the same Site signed in from the same browser, revoked:
 * the session named here is the newest sign-in of that browser, and only it counts (owner, 2026-11-26).
 *
 * Called once a session is complete, never while it waits for its second factor -- a password alone does
 * not get to end the sessions of somebody who also has the authenticator. Revoked rather than deleted,
 * like every other revocation, so the login history still shows them. A session without a device id
 * matches nothing, on either side: `=` against NULL is never true. Answers how many it revoked.
 */
export async function revokeOtherDeviceSessions(sessionId: string) {
  const { rowCount } = await getPool().query(
    `UPDATE phis.user_sessions AS other
     SET revoked_at = NOW()
     FROM phis.user_sessions AS current
     WHERE current.id = $1
       AND other.user_id = current.user_id
       AND other.site_id = current.site_id
       AND other.device_id = current.device_id
       AND other.id <> current.id
       AND other.revoked_at IS NULL
       AND other.expires_at > NOW()`,
    [sessionId],
  );
  return rowCount ?? 0;
}

/**
 * Every other live session of this account on this Site, revoked: "sign out everywhere else" from the
 * session list. The session that asks stays; it is the one standing on the page. Answers how many it
 * revoked.
 */
export async function revokeOtherUserSessionsForSite(input: {
  userId: number;
  siteId: number;
  exceptSessionId: string;
}) {
  const { rowCount } = await getPool().query(
    `UPDATE phis.user_sessions
     SET revoked_at = NOW()
     WHERE user_id = $1
       AND site_id = $2
       AND id <> $3::uuid
       AND revoked_at IS NULL
       AND expires_at > NOW()`,
    [input.userId, input.siteId, input.exceptSessionId],
  );
  return rowCount ?? 0;
}

/**
 * The other sessions of this account on this Site that still wait for a second factor, revoked: called
 * when a factor is confirmed. Complete sessions stay. Answers how many it revoked.
 */
export async function revokeOtherPendingUserSessionsForSite(input: {
  userId: number;
  siteId: number;
  exceptSessionId: string;
}) {
  const { rowCount } = await getPool().query(
    `UPDATE phis.user_sessions
     SET revoked_at = NOW()
     WHERE user_id = $1
       AND site_id = $2
       AND id <> $3::uuid
       AND auth_state <> $4::smallint
       AND revoked_at IS NULL`,
    [input.userId, input.siteId, input.exceptSessionId, PHI_AUTH_SESSION_STATES.complete],
  );
  return rowCount ?? 0;
}

export async function revokeUserSessionsForSite(userId: number, siteId: number, db?: Pick<PoolClient, "query">) {
  const pool = db ?? getPool();
  // And the person's member tokens on this Site.
  await pool.query(
    `WITH tokens AS (
       UPDATE phis.user_site_tokens SET revoked_at = NOW()
       WHERE user_id = $1 AND site_id = $2 AND revoked_at IS NULL
     )
     UPDATE phis.user_sessions
     SET revoked_at = NOW()
     WHERE user_id = $1
       AND site_id = $2
       AND revoked_at IS NULL`,
    [userId, siteId],
  );
}
