/**
 * `phis site token issue|list|revoke`: the operator's side of member tokens (AUTHENTICATION.md). The operator
 * may issue one for a member of staff without asking a second factor -- agent accounts have none, and the
 * operator can change any account anyway. Such a token is marked, and the Site Admin sees and revokes it.
 */

import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { Pool } from "pg";
import {
  PHI_MEMBER_TOKEN_DAYS_DEFAULT,
  PHI_MEMBER_TOKEN_DAYS_MAX,
  PHI_MEMBER_TOKEN_LABEL_MAX,
  PHI_MEMBER_TOKENS_MAX,
  PhiMemberTokenFlag,
  PhiMemberTokenScope,
} from "@phis/contracts/member-token";

import { phiEffectiveCoreRoleFlagsSql } from "../db/ladder-grants.mts";
import {
  createPhiMemberTokenWithDb,
  listPhiSiteMemberTokensWithDb,
  revokePhiMemberTokenWithDb,
} from "../db/user-site-tokens.mts";
import { hasPhiControlCharacters, toPhiPrintable } from "../lib/helpers/control-characters.ts";

/** `read,structure,publish` as scope bits, strictly: an unknown name is an error. */
export function readPhisMemberTokenScopes(value: string) {
  const bits = new Map(Object.entries(PhiMemberTokenScope).map(([name, bit]) => [name.toLowerCase(), bit as number]));
  let flags = 0;
  for (const name of value.split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean)) {
    const bit = bits.get(name);
    if (bit === undefined) throw new Error(`Unknown scope "${name}". Scopes: ${[...bits.keys()].join(", ")}.`);
    flags |= bit;
  }
  if (flags === 0) throw new Error(`--scope names at least one of: ${[...bits.keys()].join(", ")}.`);
  return flags;
}

export function formatPhisMemberTokenScopes(flags: number) {
  return Object.entries(PhiMemberTokenScope)
    .filter(([, bit]) => (flags & bit) !== 0)
    .map(([name]) => name.toLowerCase())
    .join(",");
}

function readDays(value: string | undefined) {
  if (value === undefined) return PHI_MEMBER_TOKEN_DAYS_DEFAULT;
  if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > PHI_MEMBER_TOKEN_DAYS_MAX) {
    throw new Error(`--expires is a number of days from 1 to ${PHI_MEMBER_TOKEN_DAYS_MAX}.`);
  }
  return Number(value);
}

/** The member of the Site `--user` names (address or user id), with the Core roles they hold there. */
async function findStaffMember(pool: Pool, siteId: number, user: string) {
  const byId = /^\d+$/u.test(user);
  const { rows } = await pool.query<{ user_id: number; email: string; core_role_flags: number }>(
    `SELECT account.id AS user_id, account.email_normalized AS email,
            ${phiEffectiveCoreRoleFlagsSql("membership.site_id", "account.id")} AS core_role_flags
     FROM phis.user_account_directory AS account
     JOIN phis.user_site_memberships AS membership ON membership.user_id = account.id AND membership.site_id = $1
     WHERE ${byId ? "account.id = $2::int" : "account.id = (SELECT user_id FROM phis.user_emails WHERE email_normalized = $2)"}`,
    [siteId, byId ? user : user.trim().toLowerCase()],
  );
  return rows[0] ?? null;
}

export async function runPhisSiteTokenCommand(input: {
  action: string | undefined;
  pool: Pool;
  site: { id: number; key: string };
  user?: string;
  scope?: string;
  expires?: string;
  label?: string;
  out?: string;
  id?: string;
  json: boolean;
  printJson: (value: unknown) => void;
}) {
  const { pool, site, json, printJson } = input;
  const required = (value: string | undefined, name: string) => {
    if (!value) throw new Error(`Missing --${name}.`);
    return value;
  };

  if (input.action === "list") {
    const all = await listPhiSiteMemberTokensWithDb(pool, site.id);
    const wanted = input.user?.trim().toLowerCase();
    const tokens = wanted ? all.filter((token) => token.email === wanted || String(token.userId) === wanted) : all;
    if (json) return printJson({ ok: true, site: site.key, tokens });
    if (tokens.length === 0) console.log(`No live member token for ${site.key}.`);
    for (const token of tokens) {
      console.log(
        `${token.id}  ${toPhiPrintable(token.email)}  ${formatPhisMemberTokenScopes(token.scopeFlags)}  expires ${token.expiresAt}  ` +
        `last used ${token.lastUsedAt ?? "never"}` +
        `${(token.flags & PhiMemberTokenFlag.OperatorIssued) !== 0 ? "  issued by the operator" : ""}  ${toPhiPrintable(token.label)}`,
      );
    }
    return;
  }

  if (input.action === "revoke") {
    const id = required(input.id, "id");
    if (!(await revokePhiMemberTokenWithDb(pool, { siteId: site.id, id }))) {
      throw new Error(`${site.key} has no live token ${id}.`);
    }
    if (json) return printJson({ ok: true, site: site.key, id, revoked: true });
    console.log(`Revoked ${id}.`);
    return;
  }

  if (input.action !== "issue") throw new Error("Use phis site token issue, list or revoke.");

  const scopeFlags = readPhisMemberTokenScopes(required(input.scope, "scope"));
  const days = readDays(input.expires);
  const label = required(input.label, "label").trim();
  if (!label || label.length > PHI_MEMBER_TOKEN_LABEL_MAX || hasPhiControlCharacters(label)) {
    throw new Error(`--label is 1 to ${PHI_MEMBER_TOKEN_LABEL_MAX} characters on one line, without control characters.`);
  }
  const out = path.resolve(required(input.out, "out"));
  const user = required(input.user, "user");
  const member = await findStaffMember(pool, site.id, user);
  if (!member) throw new Error(`${user} is not a member of ${site.key}.`);
  if (member.core_role_flags === 0) {
    throw new Error(`${toPhiPrintable(member.email)} holds no Core role on ${site.key}; member tokens are for staff.`);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const created = await createPhiMemberTokenWithDb(client, {
      userId: member.user_id,
      siteId: site.id,
      label,
      scopeFlags,
      flags: PhiMemberTokenFlag.OperatorIssued,
      days,
    });
    if (!created.ok) {
      throw new Error(created.reason === "too_many_tokens"
        ? `${member.email} has ${PHI_MEMBER_TOKENS_MAX} live tokens on ${site.key}; revoke one first.`
        : `${member.email} is not a member of ${site.key}.`);
    }
    // Written before the commit, so a file that cannot be made leaves no token nobody holds. Never over a file.
    await writeFile(out, `${created.token}\n`, { mode: 0o600, flag: "wx" });
    await client.query("COMMIT");
    if (json) return printJson({ ok: true, site: site.key, userId: member.user_id, out, view: created.view });
    console.log(`Token ${created.view.id} for ${member.email} on ${site.key} written to ${out} (0600), expires ${created.view.expiresAt}.`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
