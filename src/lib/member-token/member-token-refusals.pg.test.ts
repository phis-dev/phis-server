import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PhiBaseRole } from "@phis/contracts/access";
import { PhiMemberTokenScope } from "@phis/contracts/member-token";
import { PhiGroupMembershipFlags, PhiSiteGroupKind } from "@phis/contracts/site-groups";

import {
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../test/pg/harness";
import { runPhisSiteTokenCommand } from "@/cli/member-tokens.mts";
import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { buildSessionCookieValue, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "@/lib/auth";
import { checkRateLimit } from "@/lib/rate-limit";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";
import { createTotpCode } from "@/lib/site-auth/totp";
import { USER_ACCOUNT_FLAG_DISABLED } from "@/lib/user-flags";
import { USER_SITE_FLAG_DISABLED } from "@/lib/user-site-flags";
import { setPhiCliUserPassword } from "@/db/cli-site-admins.mts";
import { writePhiTeamGrants } from "@/db/ladder-grants.mts";
import { resetPhiSecondFactor } from "@/db/second-factor-reset.mts";
import { removeLocalSiteGroupMembership, setLocalSiteGroupMembership, setSiteGroupRetirement } from "@/db/site-groups";
import { upsertSiteAuthMethod } from "@/db/site-auth";
import { setAdminUserEnabled } from "@/db/user-admin";
import { getUserAccountByEmail, getUserAccountById, updateUserAccountFlags } from "@/db/user-accounts";
import { confirmPendingTotpFactor, createPendingTotpFactor } from "@/db/user-auth-factors";
import { createUserPasskey } from "@/db/user-passkeys";
import { createUserSession } from "@/db/user-sessions";
import { changeUserSiteFlags, getUserSiteMembership, upsertUserSiteMembership } from "@/db/user-site-memberships";
import { createPhiMemberTokenWithDb } from "@/db/user-site-tokens.mts";

import * as account from "@/app/api/v1/auth/account/tokens/route";
import * as options from "@/app/api/v1/auth/account/tokens/options/route";
import * as self from "@/app/api/site/token/route";
import * as adminTokens from "@/app/api/site/admin/member-tokens/route";
import * as addonRequests from "@/app/api/site/admin/addon-requests/route";
import * as adminUsers from "@/app/api/site/admin/users/route";
import * as secondFactor from "@/app/api/site/admin/users/second-factor/route";
import * as grants from "@/app/api/site/grants/personal/route";

/* What member tokens, their step-up and the Add-on requests refuse, and what ends a token. */

vi.mock("server-only", () => ({}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: () => {},
}));
// The signature is the library's to check; which challenge, session and passkey it answers is Core's.
const webauthn = vi.hoisted(() => ({ verified: true }));
vi.mock("@simplewebauthn/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/server")>()),
  verifyAuthenticationResponse: async () => ({
    verified: webauthn.verified,
    authenticationInfo: { newCounter: 0, credentialDeviceType: "singleDevice", credentialBackedUp: false },
  }),
}));

const configured = process.env.PHIS_PG_TEST === "1";
const { Read, Members, Settings } = PhiMemberTokenScope;

type Handler = (request: NextRequest) => Promise<Response>;

describe.skipIf(!configured)("member token and Add-on request refusals", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let other: PhiTestSite;
  const keys = new Map<number, string>();

  async function member(flags: number, on = site) {
    const userId = await createPhiTestUser(on);
    if (flags) await upsertUserSiteMembership({ userId, siteId: on.id, coreRoleFlags: flags });
    return userId;
  }

  async function token(userId: number, scopeFlags: number = Read, on = site) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const made = await createPhiMemberTokenWithDb(client, {
        userId, siteId: on.id, label: "pgtest", scopeFlags, flags: 0, days: 30,
      });
      await client.query("COMMIT");
      if (!made.ok) throw new Error(made.reason);
      return made;
    } finally {
      client.release();
    }
  }

  async function call(
    handler: unknown,
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown; on?: PhiTestSite } = {},
  ) {
    const on = init.on ?? site;
    const response = await (handler as Handler)(new NextRequest(`https://site.test${path}`, {
      method: init.method ?? "GET",
      headers: { "user-agent": "phis-site/test", "x-phis-site-key": on.key, "x-phis-token": keys.get(on.id)!, ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }));
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  const asToken = (value: string, on = site) => call(self.GET, "/api/site/token", { headers: { "x-phis-member-token": value }, on });

  async function signedIn(userId: number, on = site) {
    const session = await createUserSession({ userId, siteId: on.id, authMethodKeys: ["password"] });
    const csrf = "c".repeat(32);
    return {
      cookie: `${SESSION_COOKIE_NAME}=${buildSessionCookieValue(session.id, session.secret)}; ${CSRF_COOKIE_NAME}=${csrf}`,
      "x-csrf-token": csrf,
    };
  }

  const enableSecondFactor = (methodKey: "totp" | "passkey") => upsertSiteAuthMethod({
    siteId: site.id, methodKey, stage: "second-factor", enabled: true, sortOrder: 10,
    presentation: {}, providerInstallationKey: null,
  });

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("refusals");
    other = await createPhiTestSite("refusals-other");
    for (const each of [site, other]) {
      await pool.query(`INSERT INTO phis.site_auth_config (site_id) VALUES ($1) ON CONFLICT DO NOTHING`, [each.id]);
      await pool.query(`UPDATE phis.sites SET flags = flags | $2 WHERE id = $1`, [each.id, SITE_FLAG_ACTIVE]);
      const key = randomBytes(32).toString("hex");
      keys.set(each.id, key);
      await pool.query(
        `INSERT INTO phis.site_credentials (id, site_id, secret_hash) VALUES ($1, $2, $3)`,
        [randomUUID(), each.id, createHash("sha256").update(key).digest()],
      );
    }
  });

  beforeEach(() => {
    resetApiV1SiteKeyCacheForTest();
    webauthn.verified = true;
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("takes a passkey for the step-up only over the challenge of this session, once", async () => {
    await enableSecondFactor("passkey");
    const userId = await member(PhiBaseRole.Builder);
    let own = await signedIn(userId);
    const askOptions = (headers: Record<string, string>) =>
      call(options.POST, "/api/v1/auth/account/tokens/options", { method: "POST", headers });
    expect(await askOptions(own)).toMatchObject({ status: 409, body: { code: "second_factor_required" } });
    expect((await askOptions(await signedIn(await member(0)))).body).toMatchObject({ code: "staff_only" });

    const credentialId = randomBytes(16);
    await createUserPasskey({
      userId, siteId: site.id, label: "key", credentialId, rpId: `${site.key}.invalid`,
      publicKey: new Uint8Array(32), userHandle: "handle", signCount: 0, transports: [], flags: 0, aaguid: null,
    });
    // Enrolled during this session: it counts from the next sign-in on.
    expect(await askOptions(own)).toMatchObject({ status: 409, body: { code: "factor_too_new" } });
    own = await signedIn(userId);
    const elsewhere = await signedIn(userId);
    const answer = (challenge: string) => {
      const id = credentialId.toString("base64url");
      const encoded = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge })).toString("base64url");
      return { id, rawId: id, type: "public-key", response: { clientDataJSON: encoded, authenticatorData: "AA", signature: "AA" } };
    };
    const create = (headers: Record<string, string>, challenge: string) => call(account.POST, "/api/v1/auth/account/tokens", {
      method: "POST",
      headers,
      body: { label: "agent", scopeFlags: Read, days: 7, factor: { method: "passkey", response: answer(challenge) } },
    });
    const refused = { status: 401, body: { code: "factor_refused" } };

    const foreign = await askOptions(elsewhere);
    expect(await create(own, foreign.body.options.challenge)).toMatchObject(refused);
    webauthn.verified = false;
    expect(await create(own, (await askOptions(own)).body.options.challenge)).toMatchObject(refused);
    webauthn.verified = true;
    const { challenge } = (await askOptions(own)).body.options;
    expect((await create(own, challenge)).status).toBe(201);
    expect(await create(own, challenge)).toMatchObject(refused);
  });

  it("takes no factor enrolled after the session began", async () => {
    await enableSecondFactor("totp");
    await enableSecondFactor("passkey");
    const userId = await member(PhiBaseRole.Builder);
    const enrollTotp = async () => {
      const factor = await createPendingTotpFactor({ userId, siteId: site.id });
      const secret = Buffer.from(base32(factor.manualKey));
      await confirmPendingTotpFactor({ factorId: factor.id, userId, siteId: site.id, code: createTotpCode(secret) });
      return secret;
    };
    const passkey = async () => {
      const credentialId = randomBytes(16);
      await createUserPasskey({
        userId, siteId: site.id, label: "key", credentialId, rpId: `${site.key}.invalid`,
        publicKey: new Uint8Array(32), userHandle: "handle", signCount: 0, transports: [], flags: 0, aaguid: null,
      });
      return credentialId.toString("base64url");
    };
    // The confirming code is spent, so sign-ins and guesses below use later steps.
    const later = (secret: Buffer) => createTotpCode(secret, Date.now() + 30_000);
    const create = (headers: Record<string, string>, factor: unknown) => call(account.POST, "/api/v1/auth/account/tokens", {
      method: "POST", headers, body: { label: "agent", scopeFlags: Read, days: 7, factor },
    });
    const tooNew = { status: 409, body: { code: "factor_too_new" } };

    const stolen = await signedIn(userId);
    const planted = await enrollTotp();
    expect(await create(stolen, { method: "totp", code: later(planted) })).toMatchObject(tooNew);

    // A sign-in after it: that app counts; one added in this session still does not, beside it.
    const own = await signedIn(userId);
    const added = await enrollTotp();
    expect(await create(own, { method: "totp", code: later(added) })).toMatchObject(tooNew);
    expect((await create(own, { method: "totp", code: later(planted) })).status).toBe(201);

    await passkey();
    const next = await signedIn(userId);
    const fresh = await passkey();
    const options_ = await call(options.POST, "/api/v1/auth/account/tokens/options", { method: "POST", headers: next });
    const encoded = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options_.body.options.challenge })).toString("base64url");
    expect(await create(next, {
      method: "passkey",
      response: { id: fresh, rawId: fresh, type: "public-key", response: { clientDataJSON: encoded, authenticatorData: "AA", signature: "AA" } },
    })).toMatchObject(tooNew);
  });

  it("stops the step-up after ten guesses a minute", async () => {
    await enableSecondFactor("totp");
    const userId = await member(PhiBaseRole.Builder);
    const factor = await createPendingTotpFactor({ userId, siteId: site.id });
    const secret = Buffer.from(base32(factor.manualKey));
    await confirmPendingTotpFactor({ factorId: factor.id, userId, siteId: site.id, code: createTotpCode(secret) });
    const own = await signedIn(userId);
    const guess = (code: string) => call(account.POST, "/api/v1/auth/account/tokens", {
      method: "POST", headers: own, body: { label: "agent", scopeFlags: Read, days: 7, factor: { method: "totp", code } },
    });
    for (let index = 0; index < 10; index += 1) expect((await guess("000000")).status).toBe(401);
    // The right code is not looked at either.
    expect(await guess(createTotpCode(secret, Date.now() + 30_000))).toMatchObject({ status: 429, body: { code: "too_many_attempts" } });
  });

  it("refuses the request past 600 a minute of one token", async () => {
    const made = await token(await member(PhiBaseRole.Builder));
    for (let index = 0; index < 599; index += 1) await checkRateLimit(`member-token:${made.view.id}`, 600);
    expect((await asToken(made.token)).status).toBe(200);
    expect((await asToken(made.token)).status).toBe(429);
  });

  it("ends tokens with a second-factor reset, on that Site", async () => {
    const userId = await member(PhiBaseRole.Builder);
    await upsertUserSiteMembership({ userId, siteId: other.id, coreRoleFlags: PhiBaseRole.Builder });
    const here = await token(userId);
    const there = await token(userId, Read, other);
    await resetPhiSecondFactor(pool, { userId, siteId: site.id });
    expect((await asToken(here.token)).status).toBe(401);
    expect((await asToken(there.token, other)).status).toBe(200);
  });

  it("ends tokens where the operator overwrites the password", async () => {
    const userId = await member(PhiBaseRole.Builder);
    const { rows } = await pool.query<{ email_normalized: string }>(
      `SELECT email_normalized FROM phis.user_emails WHERE user_id = $1`, [userId],
    );
    const email = rows[0]!.email_normalized;
    await pool.query(`INSERT INTO phis.user_password_credentials (user_id, password_hash) VALUES ($1, 'x')`, [userId]);
    const made = await token(userId);
    expect(await setPhiCliUserPassword(pool, { siteId: site.id, email, passwordHash: "y", overwrite: false }))
      .toMatchObject({ ok: false });
    expect((await asToken(made.token)).status).toBe(200);
    expect(await setPhiCliUserPassword(pool, { siteId: site.id, email, passwordHash: "y", overwrite: true }))
      .toMatchObject({ ok: true, replaced: true });
    expect((await asToken(made.token)).status).toBe(401);
  });

  it("ends tokens when the Team that gave the role is left, retired or loses the role", async () => {
    const team = await createPhiTestGroup(site, "pgtest-team", PhiSiteGroupKind.Team);
    const userId = await member(0);
    const grant = async (coreRoleFlags: number) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await writePhiTeamGrants(client, {
          siteId: site.id, grants: { groupId: team, coreRoleFlags, ladders: [] } as never, grantedByUserId: null,
        });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    };
    const join = () => setLocalSiteGroupMembership({ siteId: site.id, groupId: team, userId, membershipFlags: PhiGroupMembershipFlags.Member });
    await grant(PhiBaseRole.Builder);
    for (const end of [
      () => removeLocalSiteGroupMembership({ siteId: site.id, groupId: team, userId }),
      () => setSiteGroupRetirement({ siteId: site.id, groupId: team, retired: true }),
      () => grant(0),
    ]) {
      await join();
      const made = await token(userId);
      expect((await asToken(made.token)).status).toBe(200);
      await end();
      const { rows } = await pool.query(`SELECT revoked_at FROM phis.user_site_tokens WHERE id = $1`, [made.view.id]);
      expect(rows[0].revoked_at).not.toBeNull();
      await setSiteGroupRetirement({ siteId: site.id, groupId: team, retired: false });
      await grant(PhiBaseRole.Builder);
    }
  });

  it("revokes the tokens of a disabled membership or account for good, however it was disabled", async () => {
    const revoked = async (id: string) => (await pool.query(
      `SELECT revoked_at IS NOT NULL AS revoked FROM phis.user_site_tokens WHERE id = $1`, [id],
    )).rows[0].revoked as boolean;
    for (const disable of [
      (userId: number) => setAdminUserEnabled(userId, site.id, false),
      (userId: number) => changeUserSiteFlags(userId, site.id, { set: USER_SITE_FLAG_DISABLED }),
      (userId: number) => upsertUserSiteMembership({ userId, siteId: site.id, userSiteFlags: USER_SITE_FLAG_DISABLED }),
      (userId: number) => updateUserAccountFlags(userId, { setFlags: USER_ACCOUNT_FLAG_DISABLED }),
    ]) {
      const made = await token(await member(PhiBaseRole.Builder));
      const { rows } = await pool.query<{ user_id: number }>(`SELECT user_id FROM phis.user_site_tokens WHERE id = $1`, [made.view.id]);
      await disable(rows[0]!.user_id);
      expect(await revoked(made.view.id)).toBe(true);
    }
  });

  it("issues no token from the shell to someone without a Core role", async () => {
    const userId = await member(0);
    await expect(runPhisSiteTokenCommand({
      action: "issue", pool, site, user: String(userId), scope: "read", label: "agent", out: "/nonexistent/token",
      json: true, printJson: () => {},
    })).rejects.toThrow("member tokens are for staff");
    const { rows } = await pool.query(`SELECT 1 FROM phis.user_site_tokens WHERE user_id = $1`, [userId]);
    expect(rows).toEqual([]);
  });

  it("shows and ends a Site's tokens only for that Site's Admin", async () => {
    const holder = await member(PhiBaseRole.Builder);
    const made = await token(holder);
    const path = `/api/site/admin/member-tokens?id=${made.view.id}`;
    const foreign = await signedIn(await member(PhiBaseRole.Admin, other), other);
    // The other Site's Admin, on their own Site: the token is not there.
    const list = await call(adminTokens.GET, "/api/site/admin/member-tokens", { headers: foreign, on: other });
    expect(list.status).toBe(200);
    expect(list.body.tokens.map((entry: { id: string }) => entry.id)).not.toContain(made.view.id);
    expect((await call(adminTokens.DELETE, path, { method: "DELETE", headers: foreign, on: other })).status).toBe(404);
    // And their session is none here.
    expect((await call(adminTokens.GET, "/api/site/admin/member-tokens", { headers: foreign })).status).toBe(401);
    expect((await call(adminTokens.DELETE, path, { method: "DELETE", headers: foreign })).status).toBe(401);
    const builder = await signedIn(holder);
    expect((await call(adminTokens.GET, "/api/site/admin/member-tokens", { headers: builder })).status).toBe(403);
    expect((await call(adminTokens.DELETE, path, { method: "DELETE", headers: builder })).status).toBe(403);
    expect((await asToken(made.token)).status).toBe(200);
  });

  it("bounds a Site's Add-on requests and takes no control character in a note", async () => {
    const admin = await token(await member(PhiBaseRole.Admin), Settings);
    const headers = { "x-phis-member-token": admin.token };
    const ask = (addonId: string, note = "please\nand thanks") => call(addonRequests.POST, "/api/site/admin/addon-requests", {
      method: "POST", headers, body: { addonId, note },
    });
    expect((await ask("@pgtest/bad", "a\u001b[2Kb")).status).toBe(400);
    expect((await ask("@pgtest/bad", "x".repeat(20_000))).status).toBe(413);
    const made: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const answer = await ask(`@pgtest/addon-${index}`);
      expect(answer.status).toBe(201);
      made.push(answer.body.id);
    }
    expect((await ask("@pgtest/eleventh")).status).toBe(429);
    // An open one for the same Add-on is still said as such.
    expect((await ask("@pgtest/addon-0")).body).toMatchObject({ code: "already_requested" });
    const withdraw = (id: string) => call(addonRequests.DELETE, `/api/site/admin/addon-requests?id=${id}`, { method: "DELETE", headers });
    for (const id of made) await withdraw(id);
    // Withdrawing and asking again ends at twenty a day.
    for (let index = 0; index < 10; index += 1) {
      const answer = await ask("@pgtest/again");
      expect(answer.status).toBe(201);
      await withdraw(answer.body.id);
    }
    expect((await ask("@pgtest/again")).status).toBe(429);
  });

  describe("Admin and Maintainer through a token", () => {
    let admin: number;
    let withToken: Record<string, string>;

    beforeAll(async () => {
      admin = await member(PhiBaseRole.Admin);
      withToken = { "x-phis-member-token": (await token(admin, Members)).token };
    });

    const send = (handler: unknown, path: string, method: string, headers: Record<string, string>, body?: unknown) =>
      call(handler, path, { method, headers: { "content-type": "application/json", ...headers }, body });

    async function save(userId: number, roles: string[], headers: Record<string, string>, lastName = "Member") {
      const account = await getUserAccountById(userId);
      return send(adminUsers.PUT, "/api/site/admin/users", "PUT", headers,
        { userId, email: account!.emailNormalized, firstName: "Test", lastName, roles });
    }

    const enable = (userId: number, enabled: boolean, headers: Record<string, string>) =>
      send(adminUsers.PATCH, "/api/site/admin/users", "PATCH", headers, { userId, enabled });
    const staff = (userId: number, value: boolean, headers: Record<string, string>) =>
      send(adminUsers.PATCH, "/api/site/admin/users", "PATCH", headers, { userId, staff: value });

    const membership = async (userId: number) => (await getUserSiteMembership(userId, site.id))!;
    const roleFlags = async (userId: number) => (await membership(userId)).coreRoleFlags;
    const reserved = { status: 403, body: { code: "member_token_role_reserved" } };

    it("makes nobody one, not on an edit and not on an add", async () => {
      const person = await member(PhiBaseRole.Builder);
      expect(await save(person, ["admin"], withToken)).toMatchObject(reserved);
      expect(await save(person, ["builder", "maintainer"], withToken)).toMatchObject(reserved);
      expect(await roleFlags(person)).toBe(PhiBaseRole.Builder);
      for (const role of ["admin", "maintainer"]) {
        const added = await send(adminUsers.POST, "/api/site/admin/users", "POST", withToken,
          { email: `reserved-${role}@${site.key}.test`, firstName: "Test", lastName: "Member", roles: [role] });
        expect(added).toMatchObject(reserved);
        expect(await getUserAccountByEmail(`reserved-${role}@${site.key}.test`)).toBeNull();
      }
    });

    it("changes nothing of an Admin or Maintainer", async () => {
      for (const [flag, name] of [[PhiBaseRole.Admin, "admin"], [PhiBaseRole.Maintainer, "maintainer"]] as const) {
        const person = await member(flag);
        expect(await save(person, [], withToken)).toMatchObject(reserved);
        expect(await save(person, [name], withToken, "Renamed")).toMatchObject(reserved);
        expect(await enable(person, false, withToken)).toMatchObject(reserved);
        expect(await staff(person, false, withToken)).toMatchObject(reserved);
        expect(await roleFlags(person)).toBe(flag);
        expect((await membership(person)).enabled).toBe(true);
        await setAdminUserEnabled(person, site.id, false);
        expect(await enable(person, true, withToken)).toMatchObject(reserved);
        expect((await membership(person)).enabled).toBe(false);
      }
    });

    it("takes no grant of an Admin's or Maintainer's own, in either direction", async () => {
      const person = await member(PhiBaseRole.Maintainer);
      const ladder = "@phis/server/core:accounting";
      expect(await send(grants.PUT, "/api/site/grants/personal", "PUT", withToken,
        { userId: person, grant: { ladder, level: 1, duties: 0 } })).toMatchObject(reserved);
      expect(await send(grants.DELETE, "/api/site/grants/personal", "DELETE", withToken, { userId: person, ladder }))
        .toMatchObject(reserved);
    });

    it("reaches no second factor at all", async () => {
      const person = await member(PhiBaseRole.Admin);
      const response = await send(secondFactor.DELETE, `/api/site/admin/users/second-factor?userId=${person}`, "DELETE", withToken);
      expect(response).toMatchObject({ status: 403, body: { code: "member_token_route" } });
    });

    it("still changes other members and reads everybody", async () => {
      const person = await member(PhiBaseRole.Builder);
      expect((await save(person, ["author"], withToken)).status).toBe(200);
      expect(await roleFlags(person)).toBe(PhiBaseRole.Author);
      expect((await enable(person, false, withToken)).status).toBe(200);
      const read = await send(adminUsers.GET, `/api/site/admin/users?userId=${admin}`, "GET", withToken);
      expect(read.status).toBe(200);
    });

    it("leaves the owner's own record to the own-account rules", async () => {
      expect((await save(admin, ["admin"], withToken, "Own")).status).toBe(200);
    });

    it("does not hold a browser session back", async () => {
      const session = await signedIn(admin);
      const person = await member(PhiBaseRole.Builder);
      expect((await save(person, ["maintainer"], session)).status).toBe(200);
      expect((await save(person, ["maintainer"], session, "Renamed")).status).toBe(200);
      expect((await enable(person, false, session)).status).toBe(200);
      expect((await enable(person, true, session)).status).toBe(200);
      expect((await save(person, ["admin"], session)).status).toBe(200);
      expect(await roleFlags(person)).toBe(PhiBaseRole.Admin);
    });
  });
});

function base32(value: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const character of value.replace(/[^A-Z2-7]/giu, "").toUpperCase()) {
    bits += alphabet.indexOf(character).toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  return bytes;
}
