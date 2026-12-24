/*
 * The rows of member tokens (`phis.user_site_tokens`, AUTHENTICATION.md, "Member tokens"). Plain `.mts` with
 * the queryable passed in, so the CLI (`phis site token`) and the server share it. The check a request's
 * token passes is the request actor's (`db/site-request-actor.ts`).
 */

import type { Pool, PoolClient } from "pg";
import {
  PHI_MEMBER_TOKENS_MAX,
  type PhiMemberTokenView,
  type PhiSiteMemberTokenView,
} from "@phis/contracts/member-token";

import { createPhiMemberTokenText } from "../lib/member-token/token.ts";

type Queryable = Pick<Pool | PoolClient, "query">;

export type PhiMemberTokenRow = {
  id: string;
  label: string;
  scope_flags: number;
  flags: number;
  created_at: Date | string;
  expires_at: Date | string;
  last_used_at: Date | string | null;
  last_used_address: string | null;
};

export const PHI_MEMBER_TOKEN_VIEW_COLUMNS = `token.id, token.label, token.scope_flags, token.flags,
  token.created_at, token.expires_at, token.last_used_at, host(token.last_used_address) AS last_used_address`;

const iso = (value: Date | string) => new Date(value).toISOString();

export function mapPhiMemberTokenRow(row: PhiMemberTokenRow): PhiMemberTokenView {
  return {
    id: row.id,
    label: row.label,
    scopeFlags: row.scope_flags,
    flags: row.flags,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    lastUsedAt: row.last_used_at === null ? null : iso(row.last_used_at),
    lastUsedAddress: row.last_used_address,
  };
}

/**
 * A new token of one member, or why none: `not_member`, or `too_many_tokens` where `PHI_MEMBER_TOKENS_MAX`
 * live ones exist. Takes a client inside a transaction: the membership row is locked, so two requests cannot
 * both take the last place.
 */
export async function createPhiMemberTokenWithDb(
  client: Queryable,
  input: { userId: number; siteId: number; label: string; scopeFlags: number; flags: number; days: number },
): Promise<{ ok: true; token: string; view: PhiMemberTokenView } | { ok: false; reason: "not_member" | "too_many_tokens" }> {
  const member = await client.query(
    `SELECT 1 FROM phis.user_site_memberships WHERE user_id = $1 AND site_id = $2 FOR UPDATE`,
    [input.userId, input.siteId],
  );
  if (member.rows.length === 0) return { ok: false, reason: "not_member" };
  const live = await client.query<{ live: number }>(
    `SELECT COUNT(*)::int AS live FROM phis.user_site_tokens
     WHERE site_id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > NOW()`,
    [input.siteId, input.userId],
  );
  if ((live.rows[0]?.live ?? 0) >= PHI_MEMBER_TOKENS_MAX) return { ok: false, reason: "too_many_tokens" };
  const created = createPhiMemberTokenText();
  const { rows } = await client.query<PhiMemberTokenRow>(
    `INSERT INTO phis.user_site_tokens AS token (
       id, user_id, site_id, secret_hash, label, scope_flags, flags, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + ($8::int * INTERVAL '1 day'))
     RETURNING ${PHI_MEMBER_TOKEN_VIEW_COLUMNS}`,
    [created.id, input.userId, input.siteId, created.secretHash, input.label, input.scopeFlags, input.flags, input.days],
  );
  return { ok: true, token: created.token, view: mapPhiMemberTokenRow(rows[0]!) };
}

/** One member's live tokens on one Site, newest first. */
export async function listPhiMemberTokensWithDb(db: Queryable, input: { siteId: number; userId: number }) {
  const { rows } = await db.query<PhiMemberTokenRow>(
    `SELECT ${PHI_MEMBER_TOKEN_VIEW_COLUMNS} FROM phis.user_site_tokens AS token
     WHERE token.site_id = $1 AND token.user_id = $2 AND token.revoked_at IS NULL AND token.expires_at > NOW()
     ORDER BY token.created_at DESC, token.id`,
    [input.siteId, input.userId],
  );
  return rows.map(mapPhiMemberTokenRow);
}

/** Every live token of a Site with whose it is. */
export async function listPhiSiteMemberTokensWithDb(db: Queryable, siteId: number): Promise<PhiSiteMemberTokenView[]> {
  const { rows } = await db.query<PhiMemberTokenRow & { user_id: number; name: string; email: string }>(
    `SELECT ${PHI_MEMBER_TOKEN_VIEW_COLUMNS}, token.user_id,
            COALESCE(profile.display_name, concat_ws(' ', profile.first_name, profile.last_name), '') AS name,
            directory.email_normalized AS email
     FROM phis.user_site_tokens AS token
     JOIN phis.user_account_directory AS directory ON directory.id = token.user_id
     LEFT JOIN phis.user_profiles AS profile ON profile.user_id = token.user_id
     WHERE token.site_id = $1 AND token.revoked_at IS NULL AND token.expires_at > NOW()
     ORDER BY token.created_at DESC, token.id`,
    [siteId],
  );
  return rows.map((row) => ({ ...mapPhiMemberTokenRow(row), userId: row.user_id, name: row.name, email: row.email }));
}

export const PHI_MEMBER_TOKEN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Revokes one live token of a Site, of one member where `userId` is named. Answers whose it was, or null. */
export async function revokePhiMemberTokenWithDb(
  db: Queryable,
  input: { siteId: number; id: string; userId?: number },
) {
  if (!PHI_MEMBER_TOKEN_ID_PATTERN.test(input.id)) return null;
  const { rows } = await db.query<{ user_id: number }>(
    `UPDATE phis.user_site_tokens SET revoked_at = NOW()
     WHERE id = $1 AND site_id = $2 AND ($3::int IS NULL OR user_id = $3::int) AND revoked_at IS NULL
     RETURNING user_id`,
    [input.id, input.siteId, input.userId ?? null],
  );
  return rows[0] ? { userId: rows[0].user_id } : null;
}

/** Every live token of an account, on one Site or with `siteId: null` on all of them. */
export async function revokePhiMemberTokensOfUserWithDb(db: Queryable, input: { userId: number; siteId: number | null }) {
  await db.query(
    `UPDATE phis.user_site_tokens SET revoked_at = NOW()
     WHERE user_id = $1 AND ($2::smallint IS NULL OR site_id = $2::smallint) AND revoked_at IS NULL`,
    [input.userId, input.siteId],
  );
}

/** Ended tokens (revoked or expired) longer than `retentionDays` ago go. */
export async function deleteEndedPhiMemberTokensWithDb(db: Queryable, retentionDays = 30) {
  await db.query(
    `DELETE FROM phis.user_site_tokens
     WHERE LEAST(COALESCE(revoked_at, expires_at), expires_at) < NOW() - ($1::int * INTERVAL '1 day')`,
    [retentionDays],
  );
}

/** Writes the last use, with the visitor's address; the caller decides how often. */
export async function notePhiMemberTokenUseWithDb(db: Queryable, input: { id: string; address: string | null }) {
  await db.query(
    `UPDATE phis.user_site_tokens SET last_used_at = NOW(), last_used_address = $2::inet WHERE id = $1`,
    [input.id, input.address],
  );
}
