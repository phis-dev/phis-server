import "server-only";

import type { PoolClient } from "pg";

import type { PhiGroupMembershipFlagValue, PhiSiteGroupKindValue } from "@phis/contracts/site-groups";
import type { PhiTeamJoinRequest } from "@phis/contracts/levels";

import { userDisplayNameSql } from "@/db/user-profiles";
import { getPool } from "@/lib/db";

type DbQueryable = Pick<PoolClient, "query">;

/**
 * Invitations into groups (`phis.site_group_invitations`, AUTHORIZATION.md "Group invitations").
 *
 * `state` 1 sent, 2 joined, 3 requested, 4 approved, 5 declined, 6 revoked; expiry is `expires_at`. 3 to 5
 * are a Team's alone. Only the SHA-256 of a token is ever stored. Who may invite, accept and decide is the
 * routes' question; finished rows are deleted after 30 days (`forgetFinishedPhisGroupInvitations`).
 */
export const PhiGroupInvitationState = {
  Sent: 1,
  Joined: 2,
  Requested: 3,
  Approved: 4,
  Declined: 5,
  Revoked: 6,
} as const;

export type PhiGroupInvitationStateValue = (typeof PhiGroupInvitationState)[keyof typeof PhiGroupInvitationState];

const STATE_NAMES: Record<number, string> = {
  1: "sent", 2: "joined", 3: "requested", 4: "approved", 5: "declined", 6: "revoked",
};

type InvitationRow = {
  id: number;
  site_id: number;
  group_id: number;
  email_normalized: string;
  level: number;
  invited_by_user_id: number | null;
  state: number;
  accepted_user_id: number | null;
  expires_at: Date | string;
  created_at: Date | string;
  requested_at: Date | string | null;
};

export type PhiGroupInvitationRecord = {
  id: number;
  siteId: number;
  groupId: number;
  email: string;
  level: PhiGroupMembershipFlagValue;
  invitedByUserId: number | null;
  state: PhiGroupInvitationStateValue;
  acceptedUserId: number | null;
  expiresAt: string;
  createdAt: string;
  /** Past `expiresAt` while still sent. */
  expired: boolean;
};

const COLUMNS = `id, site_id, group_id, email_normalized, level, invited_by_user_id, state, accepted_user_id,
  expires_at, created_at, requested_at`;

function mapInvitation(row: InvitationRow, now = Date.now()): PhiGroupInvitationRecord {
  const expiresAt = new Date(row.expires_at).toISOString();
  return {
    id: row.id,
    siteId: row.site_id,
    groupId: row.group_id,
    email: row.email_normalized,
    level: row.level as PhiGroupMembershipFlagValue,
    invitedByUserId: row.invited_by_user_id,
    state: row.state as PhiGroupInvitationStateValue,
    acceptedUserId: row.accepted_user_id,
    expiresAt,
    createdAt: new Date(row.created_at).toISOString(),
    expired: row.state === PhiGroupInvitationState.Sent && Date.parse(expiresAt) <= now,
  };
}

/** The state as the inviting side reads it: an open invitation past its expiry reads `expired`. */
export function phiGroupInvitationStateName(invitation: Pick<PhiGroupInvitationRecord, "state" | "expired">) {
  return invitation.expired ? "expired" : STATE_NAMES[invitation.state] ?? "unknown";
}

/**
 * Writes a new invitation; an open one for the same address into the same group is revoked by it, so only the
 * newest link works.
 */
export async function createPhiGroupInvitation(input: {
  siteId: number;
  groupId: number;
  email: string;
  level: PhiGroupMembershipFlagValue;
  invitedByUserId: number;
  tokenHash: string;
  ttlSeconds: number;
}) {
  const { rows } = await getPool().query<InvitationRow>(
    `WITH revoked AS (
       UPDATE phis.site_group_invitations
       SET state = ${PhiGroupInvitationState.Revoked}, updated_at = NOW()
       WHERE site_id = $1 AND group_id = $2 AND email_normalized = $3 AND state = ${PhiGroupInvitationState.Sent}
     )
     INSERT INTO phis.site_group_invitations (
       site_id, group_id, token_hash, email_normalized, level, invited_by_user_id, expires_at
     )
     VALUES ($1, $2, $4, $3, $5, $6, NOW() + ($7::text || ' seconds')::interval)
     RETURNING ${COLUMNS}`,
    [input.siteId, input.groupId, input.email, input.tokenHash, input.level, input.invitedByUserId, input.ttlSeconds],
  );
  return mapInvitation(rows[0]!);
}

/** A group's invitations, newest first. */
export async function listPhiGroupInvitations(siteId: number, groupId: number) {
  const { rows } = await getPool().query<InvitationRow>(
    `SELECT ${COLUMNS} FROM phis.site_group_invitations
     WHERE site_id = $1 AND group_id = $2
     ORDER BY created_at DESC, id DESC`,
    [siteId, groupId],
  );
  return rows.map((row) => mapInvitation(row));
}

export async function getPhiGroupInvitation(siteId: number, id: number) {
  const { rows } = await getPool().query<InvitationRow>(
    `SELECT ${COLUMNS} FROM phis.site_group_invitations WHERE site_id = $1 AND id = $2`,
    [siteId, id],
  );
  return rows[0] ? mapInvitation(rows[0]) : null;
}

/** Withdraws an invitation nobody has accepted yet; false where it was not open any more. */
export async function revokePhiGroupInvitation(siteId: number, id: number) {
  const { rowCount } = await getPool().query(
    `UPDATE phis.site_group_invitations SET state = ${PhiGroupInvitationState.Revoked}, updated_at = NOW()
     WHERE site_id = $1 AND id = $2 AND state = ${PhiGroupInvitationState.Sent}`,
    [siteId, id],
  );
  return (rowCount ?? 0) > 0;
}

/** The invitation a token names on a Site, with what acceptance needs of its group; null for an unknown token. */
export async function findPhiGroupInvitationByTokenHash(siteId: number, tokenHash: string) {
  const { rows } = await getPool().query<InvitationRow & {
    group_name: string; group_kind: number; group_provider_id: string; group_key: string; group_retired: boolean;
  }>(
    `SELECT ${COLUMNS.split(",").map((column) => `invitation.${column.trim()}`).join(", ")},
            grp.name AS group_name, grp.kind AS group_kind, grp.provider_id AS group_provider_id,
            grp.key AS group_key, grp.retired_at IS NOT NULL AS group_retired
     FROM phis.site_group_invitations invitation
     JOIN phis.site_groups grp ON grp.id = invitation.group_id AND grp.site_id = invitation.site_id
     WHERE invitation.site_id = $1 AND invitation.token_hash = $2`,
    [siteId, tokenHash],
  );
  const row = rows[0];
  return row
    ? {
      ...mapInvitation(row),
      groupName: row.group_name,
      groupKind: row.group_kind as PhiSiteGroupKindValue,
      groupProviderId: row.group_provider_id,
      groupKey: row.group_key,
      groupRetired: row.group_retired,
    }
    : null;
}

/**
 * Takes an open, unexpired invitation for `userId`, moving it to `state` (joined or requested). Run inside the
 * transaction that writes what acceptance means; false where another acceptance took it first, or it expired.
 */
export async function claimPhiGroupInvitationWithDb(
  db: DbQueryable,
  input: { id: number; userId: number; state: typeof PhiGroupInvitationState.Joined | typeof PhiGroupInvitationState.Requested },
) {
  const { rowCount } = await db.query(
    `UPDATE phis.site_group_invitations
     SET state = $3::smallint, accepted_user_id = $2, updated_at = NOW(),
         requested_at = CASE WHEN $3::smallint = ${PhiGroupInvitationState.Requested} THEN NOW() ELSE requested_at END
     WHERE id = $1 AND state = ${PhiGroupInvitationState.Sent} AND expires_at > NOW()`,
    [input.id, input.userId, input.state],
  );
  return (rowCount ?? 0) > 0;
}

/** The Site's open join requests, oldest first (`PhiTeamJoinRequest`). */
export async function listPhiTeamJoinRequests(siteId: number, id?: number): Promise<PhiTeamJoinRequest[]> {
  const { rows } = await getPool().query<{
    id: number; group_id: number; group_name: string; user_id: number; display_name: string | null;
    email_normalized: string; level: number; invited_by_user_id: number | null; requested_at: Date | string;
  }>(
    `SELECT invitation.id, invitation.group_id, team.name AS group_name, invitation.accepted_user_id AS user_id,
            ${userDisplayNameSql("profile")} AS display_name, invitation.email_normalized, invitation.level,
            invitation.invited_by_user_id, invitation.requested_at
     FROM phis.site_group_invitations invitation
     JOIN phis.site_groups team ON team.id = invitation.group_id AND team.site_id = invitation.site_id
     LEFT JOIN phis.user_profiles profile ON profile.user_id = invitation.accepted_user_id
     WHERE invitation.site_id = $1 AND invitation.state = ${PhiGroupInvitationState.Requested}
       AND invitation.accepted_user_id IS NOT NULL
       AND ($2::int IS NULL OR invitation.id = $2)
     ORDER BY invitation.requested_at, invitation.id`,
    [siteId, id ?? null],
  );
  return rows.map((row) => ({
    id: row.id,
    groupId: row.group_id,
    groupName: row.group_name,
    userId: row.user_id,
    displayName: row.display_name,
    email: row.email_normalized,
    level: row.level as PhiGroupMembershipFlagValue,
    // The inviter's account may be gone since; 0 then, never a made-up person.
    invitedByUserId: row.invited_by_user_id ?? 0,
    requestedAt: new Date(row.requested_at).toISOString(),
  }));
}

/** Records the decision on an open request inside the caller's transaction; false where it was not open. */
export async function decidePhiTeamJoinRequestWithDb(
  db: DbQueryable,
  input: { siteId: number; id: number; approve: boolean; decidedByUserId: number },
) {
  const { rowCount } = await db.query(
    `UPDATE phis.site_group_invitations
     SET state = $3, decided_by_user_id = $4, decided_at = NOW(), updated_at = NOW()
     WHERE site_id = $1 AND id = $2 AND state = ${PhiGroupInvitationState.Requested}`,
    [
      input.siteId, input.id,
      input.approve ? PhiGroupInvitationState.Approved : PhiGroupInvitationState.Declined,
      input.decidedByUserId,
    ],
  );
  return (rowCount ?? 0) > 0;
}
