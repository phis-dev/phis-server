import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PhiBaseRole } from "@phis/contracts/access";
import { PhiMemberTokenScope } from "@phis/contracts/member-token";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../../../test/pg/harness";
import * as ownRoute from "@/app/api/v1/auth/account/identities/[identityId]/route";
import * as adminRoute from "@/app/api/site/admin/users/identities/route";
import { linkExternalIdentity, upsertAuthProviderInstallation, upsertSiteAuthMethod } from "@/db/site-auth";
import { createUserPasskey } from "@/db/user-passkeys";
import { createUserSession } from "@/db/user-sessions";
import { changeUserSiteFlags, upsertUserSiteMembership } from "@/db/user-site-memberships";
import { createPhiMemberTokenWithDb } from "@/db/user-site-tokens.mts";
import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { buildSessionCookieValue, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "@/lib/auth";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";
import { USER_SITE_FLAG_DISABLED } from "@/lib/user-site-flags";

/* Unlinking a sign-in provider, by the account itself and by a Site's Admin or Maintainer. */

vi.mock("server-only", () => ({}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: () => {},
}));
const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; text?: string }> }));
vi.mock("@/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/email")>()),
  sendEmail: async (message: { to: string; subject: string; text?: string }) => {
    mail.sent.push(message);
    return "test-message";
  },
}));

const configured = process.env.PHIS_PG_TEST === "1";
const ISSUERS = { github: "https://github.com", google: "https://accounts.google.com" } as const;
type Provider = keyof typeof ISSUERS;

describe.skipIf(!configured)("unlinking a sign-in provider", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let other: PhiTestSite;
  const keys = new Map<number, string>();

  async function offer(on: PhiTestSite, provider: Provider) {
    await upsertAuthProviderInstallation({
      siteId: on.id, installationKey: provider, providerKey: provider, issuer: ISSUERS[provider], clientId: "client",
      secretReference: "secret", config: {}, enabled: true, callbackOrigin: null, validation: null,
    });
    await upsertSiteAuthMethod({
      siteId: on.id, methodKey: provider, stage: "primary", enabled: true, sortOrder: 30,
      presentation: {}, providerInstallationKey: provider,
    });
  }

  /**
   * A member of `site` with these providers linked. `password`: one they set themselves (`own`), the random
   * one of an invitation that they still have to change (`to-change`), or none.
   */
  async function member(providers: Provider[], options: { password?: "own" | "to-change"; roles?: number } = {}) {
    const userId = await createPhiTestUser(site);
    if (options.roles) await upsertUserSiteMembership({ userId, siteId: site.id, coreRoleFlags: options.roles });
    if (options.password) {
      await pool.query(`INSERT INTO phis.user_password_credentials (user_id, password_hash) VALUES ($1, 'x')`, [userId]);
    }
    if (options.password === "to-change") {
      await pool.query(`UPDATE phis.user_accounts SET flags = flags | $2 WHERE id = $1`, [userId, PhiUserAccountFlag.MustChangePassword]);
    }
    for (const provider of providers) {
      await linkExternalIdentity({ userId, providerKey: provider, issuer: ISSUERS[provider], subject: `${provider}-${userId}-${site.key}` });
    }
    const { rows } = await pool.query<{ id: number; provider_key: Provider }>(
      `SELECT id, provider_key FROM phis.user_auth_identities WHERE user_id = $1`, [userId],
    );
    const { rows: emails } = await pool.query<{ email_normalized: string }>(
      `SELECT email_normalized FROM phis.user_emails WHERE user_id = $1`, [userId],
    );
    return {
      userId,
      email: emails[0]!.email_normalized,
      identity: Object.fromEntries(rows.map((row) => [row.provider_key, row.id])) as Record<Provider, number>,
    };
  }

  const linked = async (userId: number) => (await pool.query<{ provider_key: string }>(
    `SELECT provider_key FROM phis.user_auth_identities WHERE user_id = $1 ORDER BY provider_key`, [userId],
  )).rows.map((row) => row.provider_key);

  async function session(userId: number, authMethodKeys: string[], on = site) {
    const made = await createUserSession({ userId, siteId: on.id, authMethodKeys });
    const csrf = "c".repeat(32);
    return {
      id: made.id,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${buildSessionCookieValue(made.id, made.secret)}; ${CSRF_COOKIE_NAME}=${csrf}`,
        "x-csrf-token": csrf,
      },
    };
  }

  const revoked = async (id: string) => (await pool.query<{ revoked: boolean }>(
    `SELECT revoked_at IS NOT NULL AS revoked FROM phis.user_sessions WHERE id = $1`, [id],
  )).rows[0]!.revoked;

  function request(path: string, method: string, headers: Record<string, string>, on: PhiTestSite) {
    return new NextRequest(`https://site.test${path}`, {
      method,
      headers: { "user-agent": "phis-site/test", "x-phis-site-key": on.key, "x-phis-token": keys.get(on.id)!, ...headers },
    });
  }

  async function answer(response: Response) {
    return { status: response.status, body: await response.json() };
  }

  const unlinkOwn = async (identityId: number | string, headers: Record<string, string>) => answer(await ownRoute.DELETE(
    request(`/api/v1/auth/account/identities/${identityId}`, "DELETE", headers, site),
    { params: Promise.resolve({ identityId: String(identityId) }) },
  ));

  const unlinkFor = async (userId: number, identityId: number, headers: Record<string, string>) => answer(await adminRoute.DELETE(
    request(`/api/site/admin/users/identities?userId=${userId}&identityId=${identityId}`, "DELETE", headers, site),
  ));

  const staff = async (roles: number) => {
    const account = await member([], { password: "own", roles });
    return { ...account, ...(await session(account.userId, ["password"])) };
  };

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("unlink");
    other = await createPhiTestSite("unlink-other");
    for (const each of [site, other]) {
      await pool.query(`INSERT INTO phis.site_auth_config (site_id) VALUES ($1) ON CONFLICT DO NOTHING`, [each.id]);
      await pool.query(`UPDATE phis.sites SET flags = flags | $2 WHERE id = $1`, [each.id, SITE_FLAG_ACTIVE]);
      const key = randomBytes(32).toString("hex");
      keys.set(each.id, key);
      await pool.query(
        `INSERT INTO phis.site_credentials (id, site_id, secret_hash) VALUES ($1, $2, $3)`,
        [randomUUID(), each.id, createHash("sha256").update(key).digest()],
      );
      await offer(each, "github");
    }
    await offer(site, "google");
  });

  beforeEach(() => {
    resetApiV1SiteKeyCacheForTest();
    mail.sent.length = 0;
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("unlinks one's own provider, ends the other sessions that used it, and mails the primary address", async () => {
    const account = await member(["github"], { password: "own" });
    const current = await session(account.userId, ["github"]);
    const same = await session(account.userId, ["github"]);
    const password = await session(account.userId, ["password"]);
    expect(await unlinkOwn(account.identity.github, current.headers)).toEqual({ status: 200, body: { ok: true } });
    expect(await linked(account.userId)).toEqual([]);
    expect([await revoked(current.id), await revoked(same.id), await revoked(password.id)]).toEqual([false, true, false]);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]!.to).toBe(account.email);
    expect(mail.sent[0]!.text).toContain("GitHub");
    expect(mail.sent[0]!.text).not.toContain("administrator");
  });

  it("answers identity_not_found for another account's identity and for no number", async () => {
    const mine = await member(["github"], { password: "own" });
    const theirs = await member(["github"], { password: "own" });
    const { headers } = await session(mine.userId, ["password"]);
    const notFound = { status: 404, body: { code: "identity_not_found" } };
    for (const id of [theirs.identity.github, "abc", "99999999999"]) {
      expect(await unlinkOwn(id, headers)).toMatchObject(notFound);
    }
    expect(await linked(theirs.userId)).toEqual(["github"]);
  });

  it("keeps a way in: not a password still to be changed, but a passkey of the host or another provider", async () => {
    const account = await member(["github"]);
    const { headers } = await session(account.userId, ["github"]);
    const refused = { status: 409, body: { code: "last_sign_in_method" } };
    expect(await unlinkOwn(account.identity.github, headers)).toMatchObject(refused);
    expect(await linked(account.userId)).toEqual(["github"]);
    expect(mail.sent).toEqual([]);
    const passkey = { userId: account.userId, siteId: site.id, label: "key", publicKey: new Uint8Array(32),
      userHandle: "handle", signCount: 0, transports: [], flags: 0, aaguid: null };
    // A passkey of a host the Site has left cannot sign in.
    await createUserPasskey({ ...passkey, credentialId: randomBytes(16), rpId: "old.invalid" });
    expect(await unlinkOwn(account.identity.github, headers)).toMatchObject(refused);
    await createUserPasskey({ ...passkey, credentialId: randomBytes(16), rpId: `${site.key}.invalid` });
    expect((await unlinkOwn(account.identity.github, headers)).status).toBe(200);
  });

  it("lets only one of two removals at once through", async () => {
    const account = await member(["github", "google"]);
    const { headers } = await session(account.userId, ["github"]);
    const answers = await Promise.all([
      unlinkOwn(account.identity.github, headers),
      unlinkOwn(account.identity.google, headers),
    ]);
    expect(answers.map((entry) => entry.status).sort()).toEqual([200, 409]);
    expect(await linked(account.userId)).toHaveLength(1);
  });

  async function passwordOn(on: PhiTestSite, enabled: boolean) {
    await upsertSiteAuthMethod({
      siteId: on.id, methodKey: "password", stage: "primary", enabled, sortOrder: 10,
      presentation: {}, providerInstallationKey: null,
    });
  }

  const listFor = async (userId: number, headers: Record<string, string>) => answer(await adminRoute.GET(
    request(`/api/site/admin/users/identities?userId=${userId}`, "GET", headers, site),
  ));

  it("refuses an Admin where the Site would lock the member out", async () => {
    // A password still to be changed is nobody's way in.
    const invited = await member(["github"], { password: "to-change" });
    const admin = await staff(PhiBaseRole.Admin);
    expect(await unlinkFor(invited.userId, invited.identity.github, admin.headers))
      .toMatchObject({ status: 409, body: { code: "last_sign_in_method" } });
  });

  it("keeps a way in on another Site too, without naming it, and a disabled membership does not count", async () => {
    const account = await member(["github", "google"]);
    // There the password is off and google is not offered: github alone signs in.
    await upsertUserSiteMembership({ userId: account.userId, siteId: other.id });
    await passwordOn(other, false);
    const { headers } = await session(account.userId, ["google"]);
    const refusal = await unlinkOwn(account.identity.github, headers);
    expect(refusal).toMatchObject({ status: 409, body: { code: "last_sign_in_method" } });
    expect(JSON.stringify(refusal.body)).not.toContain(other.key);
    expect(await linked(account.userId)).toEqual(["github", "google"]);
    await changeUserSiteFlags(account.userId, other.id, { set: USER_SITE_FLAG_DISABLED });
    expect((await unlinkOwn(account.identity.github, headers)).status).toBe(200);
  });

  it("is not blocked by a Site that offers the account no way in as it is", async () => {
    // There only github and the password are offered, the password is off, and this account has no github.
    const account = await member(["google"], { password: "own" });
    await upsertUserSiteMembership({ userId: account.userId, siteId: other.id });
    await passwordOn(other, false);
    const { headers } = await session(account.userId, ["password"]);
    expect(await unlinkOwn(account.identity.google, headers)).toEqual({ status: 200, body: { ok: true } });
    expect(await linked(account.userId)).toEqual([]);
  });

  it("answers staff account_shared for an account of another Site too, and the person still unlinks", async () => {
    const account = await member(["github"], { password: "own" });
    await upsertUserSiteMembership({ userId: account.userId, siteId: other.id });
    await passwordOn(other, true);
    const shared = { status: 409, body: { code: "account_shared" } };
    for (const roles of [PhiBaseRole.Admin, PhiBaseRole.Maintainer]) {
      const actor = await staff(roles);
      expect(await listFor(account.userId, actor.headers)).toMatchObject(shared);
      expect(await unlinkFor(account.userId, account.identity.github, actor.headers)).toMatchObject(shared);
    }
    // A disabled membership elsewhere is still one.
    await changeUserSiteFlags(account.userId, other.id, { set: USER_SITE_FLAG_DISABLED });
    expect(await listFor(account.userId, (await staff(PhiBaseRole.Admin)).headers)).toMatchObject(shared);
    expect(await linked(account.userId)).toEqual(["github"]);
    const { headers } = await session(account.userId, ["password"]);
    expect((await unlinkOwn(account.identity.github, headers)).status).toBe(200);
  });

  it("lets a Maintainer unlink for a member, ends the member's sessions of that provider and says who did it", async () => {
    const account = await member(["github"], { password: "own" });
    const there = await session(account.userId, ["github"]);
    const maintainer = await staff(PhiBaseRole.Maintainer);
    const listed = await listFor(account.userId, maintainer.headers);
    expect(listed).toMatchObject({ status: 200, body: { identities: [{ id: account.identity.github, providerKey: "github" }] } });
    expect(Object.keys(listed.body.identities[0]).sort()).toEqual(["createdAt", "id", "lastUsedAt", "providerKey"]);
    expect(await unlinkFor(account.userId, account.identity.github, maintainer.headers)).toEqual({ status: 200, body: { ok: true } });
    expect(await revoked(there.id)).toBe(true);
    expect(await revoked(maintainer.id)).toBe(false);
    expect(mail.sent[0]!.to).toBe(account.email);
    expect(mail.sent[0]!.text).toContain(`An administrator of ${site.key} did this.`);
  });

  it("refuses one's own unlink without a session and without or with a wrong CSRF token", async () => {
    const account = await member(["github"], { password: "own" });
    const { cookie, "x-csrf-token": csrf } = (await session(account.userId, ["password"])).headers;
    const unlink = async (headers: Record<string, string>) => (await unlinkOwn(account.identity.github, headers)).status;
    expect(await unlink({ "x-csrf-token": csrf, cookie: `${CSRF_COOKIE_NAME}=${csrf}` })).toBe(401);
    expect(await unlink({})).toBe(403);
    // A foreign page can send the cookies and not the token, which it cannot read.
    expect(await unlink({ cookie, "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await unlink({ cookie, "x-csrf-token": "d".repeat(32) })).toBe(403);
    expect(await linked(account.userId)).toEqual(["github"]);
  });

  it("refuses the staff unlink without a session and from another origin", async () => {
    // `/api/site/*` carries no CSRF token: the session cookie, and the guard's look at where the write came from.
    const account = await member(["github"], { password: "own" });
    const { headers } = await staff(PhiBaseRole.Admin);
    const unlink = async (extra: Record<string, string>) => (await unlinkFor(account.userId, account.identity.github, extra)).status;
    expect(await unlink({})).toBe(401);
    const origins: Record<string, string>[] = [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.invalid" }];
    for (const origin of origins) {
      expect(await unlink({ ...headers, ...origin }), JSON.stringify(origin)).toBe(403);
    }
    expect(await linked(account.userId)).toEqual(["github"]);
  });

  it("lists to nobody else: other roles, non-members, one's own account, member tokens, no session", async () => {
    const account = await member(["github"], { password: "own" });
    const admin = await staff(PhiBaseRole.Admin);
    const stranger = await createPhiTestUser(other);
    for (const roles of [PhiBaseRole.Builder, PhiBaseRole.Publisher, PhiBaseRole.Author, 0]) {
      const actor = await staff(roles);
      expect((await listFor(account.userId, actor.headers)).status, `${roles}`).toBe(403);
    }
    expect((await listFor(stranger, admin.headers)).status).toBe(404);
    expect((await listFor(admin.userId, admin.headers)).status).toBe(403);
    expect((await listFor(account.userId, {})).status).toBe(401);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const made = await createPhiMemberTokenWithDb(client, {
        userId: admin.userId, siteId: site.id, label: "pgtest", scopeFlags: PhiMemberTokenScope.Members, flags: 0, days: 1,
      });
      await client.query("COMMIT");
      if (!made.ok) throw new Error(made.reason);
      expect(await listFor(account.userId, { "x-phis-member-token": made.token }))
        .toMatchObject({ status: 403, body: { code: "member_token_route" } });
    } finally {
      client.release();
    }
  });

  it("is closed to other roles, to non-members, to one's own account and to member tokens", async () => {
    const account = await member(["github"], { password: "own" });
    const admin = await staff(PhiBaseRole.Admin);
    const builder = await staff(PhiBaseRole.Builder);
    const stranger = await createPhiTestUser(other);
    expect((await unlinkFor(account.userId, account.identity.github, builder.headers)).status).toBe(403);
    expect((await unlinkFor(stranger, account.identity.github, admin.headers)).status).toBe(404);
    expect((await unlinkFor(admin.userId, account.identity.github, admin.headers)).status).toBe(403);
    // Another member's identity under this member's id.
    const second = await member(["github"], { password: "own" });
    expect(await unlinkFor(second.userId, account.identity.github, admin.headers))
      .toMatchObject({ status: 404, body: { code: "identity_not_found" } });

    const client = await pool.connect();
    let token: string;
    try {
      await client.query("BEGIN");
      const made = await createPhiMemberTokenWithDb(client, {
        userId: admin.userId, siteId: site.id, label: "pgtest", scopeFlags: PhiMemberTokenScope.Members, flags: 0, days: 1,
      });
      await client.query("COMMIT");
      if (!made.ok) throw new Error(made.reason);
      token = made.token;
    } finally {
      client.release();
    }
    expect(await unlinkFor(account.userId, account.identity.github, { "x-phis-member-token": token }))
      .toMatchObject({ status: 403, body: { code: "member_token_route" } });
    expect(await linked(account.userId)).toEqual(["github"]);
  });
});
