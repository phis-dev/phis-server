import "server-only";

import type { NextRequest } from "next/server";
import type { PhiMemberTokenView } from "@phis/contracts/member-token";

import { getPool } from "@/lib/db";
import {
  mapPhisAddonCapabilityStateRows,
  phisAddonCapabilityStatesSql,
  type PhisAddonCapabilityStateRow,
} from "@/db/server-addons";
import {
  phiEffectiveGroupMemberRowsSql,
  projectPhiEffectiveGroupClaims,
  type PhiEffectiveGroupMemberRow,
} from "@/db/site-groups";
import {
  phiLadderStandingRowsSql,
  phiEffectiveCoreRoleFlagsSql,
  phiTeamCoreRoleFlagsSql,
  type PhiLadderStandingRow,
} from "@/db/ladder-grants.mts";
import { mapUserAccountRow, userAccountProjection, type UserAccountRow } from "@/db/user-accounts";
import {
  acceptSession,
  mapSessionRow,
  PHI_SESSION_ROW_COLUMNS,
  PHI_SESSION_ROW_FROM,
  readSessionCookie,
  type SessionAcceptOptions,
  type UserSessionRecord,
} from "@/db/user-sessions";
import { composeEffectiveUserSiteAuthorization } from "@/db/user-site-memberships";
import {
  mapPhiMemberTokenRow,
  PHI_MEMBER_TOKEN_VIEW_COLUMNS,
  type PhiMemberTokenRow,
} from "@/db/user-site-tokens.mts";
import {
  availablePhisProviderIdsOf,
  composePhisCapabilitySnapshot,
  listPhisSnapshotAddonIds,
} from "@/lib/addons/capability-snapshot";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import type { PhiRoleProviderId } from "@/lib/authorization";
import { phiPrepared } from "@/lib/db-prepared";
import { matchesPhiMemberTokenHash } from "@/lib/member-token/token";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { USER_ACCOUNT_FLAG_DISABLED, USER_ACCOUNT_FLAG_MUST_CHANGE_PASSWORD } from "@/lib/user-flags";
import { USER_SITE_FLAG_DISABLED } from "@/lib/user-site-flags";

/** What both reads ask beside the person: everything the authorization is composed from. */
type ActorAuthorizationRow = {
  authorization_revision: number;
  role_claims: Array<{ provider_id: string; role_flags: number }>;
  team_core_role_flags: number;
  ladder_rows: PhiLadderStandingRow[];
  group_rows: PhiEffectiveGroupMemberRow[];
  addon_states: PhisAddonCapabilityStateRow[];
  account_row: UserAccountRow | null;
};

type SiteRequestActorRow = UserSessionRecord & ActorAuthorizationRow;

/** `source` names the row that says who and where (`user_id`, `site_id`); `$2` is the Add-on ids. */
function actorAuthorizationSql(source: string, account: boolean) {
  const accountSql = account
    ? `(SELECT row_to_json(account_row) FROM (
         ${userAccountProjection()}
         WHERE account.id = ${source}.user_id
         LIMIT 1
       ) AS account_row)`
    : "NULL";
  return `membership.authorization_revision,
            COALESCE((
              SELECT json_agg(json_build_object('provider_id', claim.provider_id, 'role_flags', claim.role_flags)
                              ORDER BY claim.provider_id)
              FROM phis.user_site_role_claims AS claim
              WHERE claim.user_id = ${source}.user_id
                AND claim.site_id = ${source}.site_id
            ), '[]'::json) AS role_claims,
            (${phiTeamCoreRoleFlagsSql(`${source}.site_id`, `${source}.user_id`)})::int AS team_core_role_flags,
            COALESCE((
              SELECT json_agg(ladder_row)
              FROM (${phiLadderStandingRowsSql(`${source}.site_id`, `${source}.user_id`)}) AS ladder_row
            ), '[]'::json) AS ladder_rows,
            COALESCE((
              SELECT json_agg(group_row)
              FROM (${phiEffectiveGroupMemberRowsSql(`${source}.site_id`, `${source}.user_id`)}) AS group_row
            ), '[]'::json) AS group_rows,
            COALESCE((
              SELECT json_agg(addon_row)
              FROM (${phisAddonCapabilityStatesSql("$2::text[]", `${source}.site_id`)}) AS addon_row
            ), '[]'::json) AS addon_states,
            ${accountSql} AS account_row`;
}

function composeActorSiteRole(
  manifest: ReturnType<typeof getPhisAddonInstalledManifest>,
  who: { userId: number; siteId: number; siteFlags: number },
  row: ActorAuthorizationRow,
) {
  const availableProviderIds = availablePhisProviderIdsOf(
    composePhisCapabilitySnapshot(manifest, mapPhisAddonCapabilityStateRows(row.addon_states)),
  );
  return composeEffectiveUserSiteAuthorization({
    userId: who.userId,
    siteId: who.siteId,
    membership: { siteFlags: who.siteFlags, authorizationRevision: row.authorization_revision },
    persistedRoleClaims: row.role_claims.map((claim) => ({
      providerId: claim.provider_id as PhiRoleProviderId,
      flags: claim.role_flags,
    })),
    teamCoreRoleFlags: row.team_core_role_flags,
    ladderRows: row.ladder_rows,
    groupClaims: projectPhiEffectiveGroupClaims(row.group_rows, availableProviderIds),
    availableProviderIds,
  });
}

/**
 * The signed-in actor of a request -- session, authorization and, where asked for, the account -- from
 * one statement.
 *
 * Every signed-in request asks who is behind it before it does anything else, and the answer used to
 * come from five statements one after the other: the session, the membership again, the role claims,
 * the Add-on states for the capability snapshot, the group claims, the Team roles and the ladder standing -- and the account where a handler
 * needed it. All of it hangs off the one session row, so it is read as one row here: the session
 * projection `getSessionFromRequest` reads, with the rest as subqueries beside it. The subqueries are
 * the same SQL the single readers use (`phiEffectiveGroupMemberRowsSql`,
 * `phisAddonCapabilityStatesSql`, `userAccountProjection`), and the same code turns the rows into an
 * answer (`acceptSession`, `composePhisCapabilitySnapshot`, `projectPhiEffectiveGroupClaims`,
 * `composeEffectiveUserSiteAuthorization`), so this read cannot decide differently from them.
 *
 * Reading the authorization before the session's checks have passed costs nothing: a session that fails
 * them is answered null and what was read beside it is dropped. The rare follow-ups stay where they
 * are -- a session whose policy changed is reevaluated inside `acceptSession`, and `touchSession`
 * remains its own write.
 */
export async function getSiteRequestActorFromRequest(
  request: NextRequest,
  siteId: number,
  options: SessionAcceptOptions & {
    /** Also read the account, as `getUserAccountById` reads it. */
    account?: boolean;
  } = {},
) {
  const parsed = readSessionCookie(request);
  if (!parsed) {
    return null;
  }

  const manifest = getPhisAddonInstalledManifest();
  const addonIds = listPhisSnapshotAddonIds(manifest);
  const { rows } = await getPool().query<SiteRequestActorRow>(phiPrepared(
    `SELECT ${PHI_SESSION_ROW_COLUMNS},
            ${actorAuthorizationSql("session", Boolean(options.account))}
     FROM ${PHI_SESSION_ROW_FROM}
     WHERE session.id = $1
     LIMIT 1`,
    [parsed.sessionId, addonIds],
  ));
  const row = rows[0];
  if (!row) {
    return null;
  }

  const session = await acceptSession(mapSessionRow(row), parsed, siteId, options);
  if (!session) {
    return null;
  }

  const siteRole = composeActorSiteRole(
    manifest,
    { userId: session.userId, siteId: session.siteId, siteFlags: row.user_site_flags ?? 0 },
    row,
  );
  return {
    session,
    siteRole,
    user: row.account_row ? mapUserAccountRow(row.account_row) : null,
  };
}

type MemberTokenActorRow = PhiMemberTokenRow & ActorAuthorizationRow & {
  user_id: number;
  site_id: number;
  secret_hash: Buffer;
  revoked_at: Date | string | null;
  account_flags: number;
  user_site_flags: number;
  core_role_flags: number;
  email: string;
};

export type PhiMemberTokenActor = {
  /** Shaped as a session, so the routes read a person the same way either way. Never a session row. */
  session: ReturnType<typeof mapSessionRow>;
  siteRole: ReturnType<typeof composeActorSiteRole>;
  token: PhiMemberTokenView;
  email: string;
  coreRoleFlags: number;
};

/**
 * The actor of a request that carries a member token: the same one statement as a session's, with the token
 * row in place of the session row. `invalid` covers an unknown, revoked or foreign token and an account that
 * may not sign in; `expired` is said only for a token that is otherwise good, so it tells nothing about
 * somebody else's. Nothing here reads a cookie.
 */
export async function getPhiMemberTokenActor(
  parsed: { id: string; secretHash: Buffer },
  siteId: number,
): Promise<{ ok: true; actor: PhiMemberTokenActor } | { ok: false; reason: "invalid" | "expired" }> {
  const manifest = getPhisAddonInstalledManifest();
  const addonIds = listPhisSnapshotAddonIds(manifest);
  const { rows } = await getPool().query<MemberTokenActorRow>(phiPrepared(
    `SELECT ${PHI_MEMBER_TOKEN_VIEW_COLUMNS}, token.user_id, token.site_id, token.secret_hash, token.revoked_at,
            account.flags AS account_flags, directory.email_normalized AS email,
            membership.user_site_flags,
            ${phiEffectiveCoreRoleFlagsSql("token.site_id", "token.user_id")} AS core_role_flags,
            ${actorAuthorizationSql("token", false)}
     FROM phis.user_site_tokens AS token
     JOIN phis.user_accounts AS account
       ON account.id = token.user_id
     JOIN phis.user_account_directory AS directory
       ON directory.id = token.user_id
     JOIN phis.user_site_memberships AS membership
       ON membership.user_id = token.user_id
      AND membership.site_id = token.site_id
     WHERE token.id = $1
     LIMIT 1`,
    [parsed.id, addonIds],
  ));
  const row = rows[0];
  if (
    !row ||
    !matchesPhiMemberTokenHash(parsed.secretHash, row.secret_hash) ||
    row.site_id !== siteId ||
    row.revoked_at !== null ||
    (row.account_flags & (USER_ACCOUNT_FLAG_DISABLED | USER_ACCOUNT_FLAG_MUST_CHANGE_PASSWORD)) !== 0 ||
    (row.user_site_flags & USER_SITE_FLAG_DISABLED) !== 0
  ) {
    return { ok: false, reason: "invalid" };
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    return { ok: false, reason: "expired" };
  }
  const token = mapPhiMemberTokenRow(row);
  const session = mapSessionRow({
    id: row.id,
    user_id: row.user_id,
    site_id: row.site_id,
    session_secret_hash: row.secret_hash,
    authenticated_at: row.created_at,
    assurance_level: 1,
    auth_state: PHI_AUTH_SESSION_STATES.complete,
    auth_policy_revision: 0,
    auth_method_keys: [],
    next_path: "/",
    expires_at: row.expires_at,
    last_seen_at: row.last_used_at ?? row.created_at,
    created_at: row.created_at,
    revoked_at: null,
    ip_address: row.last_used_address,
    user_agent: null,
    account_flags: row.account_flags,
    user_site_flags: row.user_site_flags,
    core_role_flags: row.core_role_flags,
  });
  return {
    ok: true,
    actor: {
      session,
      siteRole: composeActorSiteRole(
        manifest,
        { userId: row.user_id, siteId: row.site_id, siteFlags: row.user_site_flags },
        row,
      ),
      token,
      email: row.email,
      coreRoleFlags: row.core_role_flags,
    },
  };
}
