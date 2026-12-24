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
} from "../../../test/pg/harness";
import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { buildSessionCookieValue, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from "@/lib/auth";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";
import { createPhiMemberTokenText } from "@/lib/member-token/token";
import { getPhiTransportDoorMark } from "@/lib/transport-door";
import { PHI_MEMBER_TOKEN_ROUTE_ROWS } from "@/lib/member-token/routes";
import { createTotpCode } from "@/lib/site-auth/totp";
import { upsertSiteAuthMethod } from "@/db/site-auth";
import { confirmPendingTotpFactor, createPendingTotpFactor } from "@/db/user-auth-factors";
import { upsertUserSiteMembership } from "@/db/user-site-memberships";
import { createUserSession, getSessionFromRequest, revokeUserSessions, revokeUserSessionsForSite } from "@/db/user-sessions";
import { createPhiMemberTokenWithDb } from "@/db/user-site-tokens.mts";
import { fulfilPhisSiteAddonRequestsWithDb, answerPhisSiteAddonRequestWithDb } from "@/db/site-addon-requests.mts";

import * as account from "@/app/api/v1/auth/account/tokens/route";
import * as self from "@/app/api/site/token/route";
import * as adminTokens from "@/app/api/site/admin/member-tokens/route";
import * as addonRequests from "@/app/api/site/admin/addon-requests/route";

/*
 * Member tokens through the real guard and the real database: the Site's key, the token, the scope, the
 * member's own rights, and everything that ends a token.
 */

vi.mock("server-only", () => ({}));
// Mail is sent after the answer; nothing here reaches a mail server.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: () => {},
}));

const configured = process.env.PHIS_PG_TEST === "1";
const { Read, Structure, Settings } = PhiMemberTokenScope;

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>;

describe.skipIf(!configured)("member tokens on the database", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let other: PhiTestSite;
  const keys = new Map<number, string>();
  const people = { builder: 0, admin: 0, customer: 0 };

  async function role(userId: number, flags: number, on = site) {
    await upsertUserSiteMembership({ userId, siteId: on.id, coreRoleFlags: flags });
  }

  async function token(userId: number, scopeFlags: number = Read, on = site, days = 30) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const made = await createPhiMemberTokenWithDb(client, {
        userId, siteId: on.id, label: "pgtest", scopeFlags, flags: 0, days,
      });
      await client.query("COMMIT");
      if (!made.ok) throw new Error(made.reason);
      return made;
    } finally {
      client.release();
    }
  }

  function headers(on: PhiTestSite, extra: Record<string, string> = {}) {
    return {
      "user-agent": "phis-site/test",
      "x-phis-site-key": on.key,
      "x-phis-token": keys.get(on.id)!,
      ...extra,
    };
  }

  async function call(
    handler: unknown,
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown; on?: PhiTestSite; bare?: boolean } = {},
  ) {
    const response = await (handler as Handler)(new NextRequest(`https://site.test${path}`, {
      method: init.method ?? "GET",
      headers: init.bare ? init.headers : headers(init.on ?? site, init.headers),
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }), { params: Promise.resolve({
      kind: "news", id: "1", scope: "acme", name: "x", commandId: "x", scopeId: "1", token: "x", partNumber: "1",
      version: "1", file: "x", version_: "1", addonId: "x",
    }) as Promise<never> });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  const asToken = (value: string, on = site) => call(self.GET, "/api/site/token", { headers: { "x-phis-member-token": value }, on });

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("tokens");
    other = await createPhiTestSite("tokens-other");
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
    for (const name of Object.keys(people) as (keyof typeof people)[]) {
      people[name] = await createPhiTestUser(site);
    }
    await pool.query(`INSERT INTO phis.user_site_memberships (user_id, site_id) VALUES ($1, $2)`, [people.builder, other.id]);
  });

  beforeEach(async () => {
    resetApiV1SiteKeyCacheForTest();
    await pool.query(`DELETE FROM phis.user_site_tokens WHERE site_id = ANY($1::smallint[])`, [[site.id, other.id]]);
    await role(people.builder, PhiBaseRole.Builder);
    await role(people.builder, PhiBaseRole.Builder, other);
    await role(people.admin, PhiBaseRole.Admin);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("answers a live token about itself and writes its use", async () => {
    const made = await token(people.builder);
    const answer = await asToken(made.token);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ site: site.key, userId: people.builder, roleTags: ["builder"] });
    const { rows } = await pool.query(`SELECT last_used_at FROM phis.user_site_tokens WHERE id = $1`, [made.view.id]);
    expect(rows[0].last_used_at).not.toBeNull();
  });

  it("refuses an unknown, a foreign, a revoked and an expired token", async () => {
    expect((await asToken(createPhiMemberTokenText().token)).body).toMatchObject({ code: "member_token_invalid" });
    expect((await asToken("not-a-token")).status).toBe(401);
    const made = await token(people.builder);
    // The right id with another secret.
    expect((await asToken(made.token.slice(0, -64) + "0".repeat(64))).status).toBe(401);
    // Another Site's token, presented with that Site's own key.
    const foreign = await asToken(made.token, other);
    expect(foreign).toMatchObject({ status: 401, body: { code: "member_token_invalid" } });
    await pool.query(`UPDATE phis.user_site_tokens SET created_at = NOW() - INTERVAL '2 days', expires_at = NOW() - INTERVAL '1 day' WHERE id = $1`, [made.view.id]);
    expect((await asToken(made.token)).body).toMatchObject({ code: "member_token_expired" });
    const second = await token(people.builder);
    expect((await call(self.DELETE, "/api/site/token", { method: "DELETE", headers: { "x-phis-member-token": second.token } })).status).toBe(200);
    expect((await asToken(second.token)).body).toMatchObject({ code: "member_token_invalid" });
  });

  it("is nothing without the Site's key, with a wrong one or with another Site's", async () => {
    const made = await token(people.builder);
    const base = { "user-agent": "phis-site/test", "x-phis-site-key": site.key, "x-phis-member-token": made.token };
    for (const key of [undefined, "f".repeat(64), keys.get(other.id)]) {
      const answer = await call(self.GET, "/api/site/token", { bare: true, headers: { ...base, ...(key ? { "x-phis-token": key } : {}) } });
      expect(answer.status).toBe(403);
    }
  });

  it("refuses a disabled account, a disabled membership and a required password change", async () => {
    const made = await token(people.builder);
    for (const [table, column, flag] of [
      ["user_accounts", "flags", 1],
      ["user_accounts", "flags", 2],
      ["user_site_memberships", "user_site_flags", 1],
    ] as const) {
      const where = table === "user_accounts" ? "id = $1" : `user_id = $1 AND site_id = ${site.id}`;
      const { rows } = await pool.query(`SELECT ${column} AS value FROM phis.${table} WHERE ${where}`, [people.builder]);
      const { USER_ACCOUNT_FLAG_DISABLED, USER_ACCOUNT_FLAG_MUST_CHANGE_PASSWORD } = await import("@/lib/user-flags");
      const { USER_SITE_FLAG_DISABLED } = await import("@/lib/user-site-flags");
      const bit = table === "user_site_memberships"
        ? USER_SITE_FLAG_DISABLED
        : flag === 1 ? USER_ACCOUNT_FLAG_DISABLED : USER_ACCOUNT_FLAG_MUST_CHANGE_PASSWORD;
      await pool.query(`UPDATE phis.${table} SET ${column} = ${column} | $2 WHERE ${where}`, [people.builder, bit]);
      expect((await asToken(made.token)).status, `${table} ${flag}`).toBe(401);
      await pool.query(`UPDATE phis.${table} SET ${column} = $2 WHERE ${where}`, [people.builder, rows[0].value]);
    }
    expect((await asToken(made.token)).status).toBe(200);
  });

  it("never passes a token as a session cookie or a session cookie as a token", async () => {
    const made = await token(people.builder);
    const [, id, secret] = /^phismt_([0-9a-f]{32})_([0-9a-f]{64})$/u.exec(made.token)!;
    for (const value of [made.token, buildSessionCookieValue(made.view.id, made.token), buildSessionCookieValue(made.view.id, secret!)]) {
      const request = new NextRequest("https://site.test/api/site/x", { headers: { cookie: `${SESSION_COOKIE_NAME}=${value}` } });
      expect(await getSessionFromRequest(request, site.id), id).toBeNull();
    }
    const session = await createUserSession({ userId: people.builder, siteId: site.id, authMethodKeys: ["password"] });
    expect((await asToken(buildSessionCookieValue(session.id, session.secret))).status).toBe(401);
    expect((await asToken(`phismt_${session.id.replace(/-/gu, "")}_${session.secret.padEnd(64, "0").slice(0, 64)}`)).status).toBe(401);
  });

  it("opens every route of its table to a token alone, and no other route at all", async () => {
    const modules = import.meta.glob("../../app/api/site/**/route.ts");
    const bogus = createPhiMemberTokenText().token;
    const listed = new Set(PHI_MEMBER_TOKEN_ROUTE_ROWS.flatMap(([path, methods]) => methods.map((method) => `${method} ${path}`)));
    const failures: string[] = [];
    let opened = 0;
    let closed = 0;
    for (const [file, load] of Object.entries(modules)) {
      const route = file.replace("../../app/api/site/", "").replace(/\/route\.ts$/u, "").replace(/\[[^\]]+\]/gu, "*");
      const handlers = await load() as Record<string, unknown>;
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        if (!handlers[method]) continue;
        const open = listed.has(`${method} ${route}`);
        const path = `/api/site/${route.replace(/\*/gu, "news")}`;
        const answer = await call(handlers[method], path, {
          method,
          headers: { "x-phis-member-token": bogus },
          ...(method === "GET" || method === "DELETE" ? {} : { body: {} }),
        });
        const expected = open ? [401, "member_token_invalid"] : [403, "member_token_route"];
        // Refused before the token is looked at or behind a 404: an upload session and a group are looked up
        // first, and these answer the same for no resource as for no right.
        if (open && route.startsWith("media/uploads/*") && answer.status === 404) continue;
        if (!open && route.startsWith("groups") && answer.status === 400) continue;
        if (!open && route === "media/spaces/*" && answer.status === 400) continue;
        if (open) opened += 1;
        else closed += 1;
        if (answer.status !== expected[0] || answer.body?.code !== expected[1]) {
          failures.push(`${method} ${route}: ${answer.status} ${JSON.stringify(answer.body)}`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(opened).toBeGreaterThan(60);
    expect(closed).toBeGreaterThan(60);
  }, 60_000);

  it("answers nothing over the transport host without a Site's key", async () => {
    const modules = import.meta.glob("../../app/api/{site,v1}/**/route.ts");
    const answered: string[] = [];
    let asked = 0;
    for (const [file, load] of Object.entries(modules)) {
      const route = file.replace("../../app/api/", "").replace(/\/route\.ts$/u, "");
      const handlers = await load() as Record<string, unknown>;
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
        if (!handlers[method]) continue;
        asked += 1;
        const answer = await call(handlers[method], `/api/${route.replace(/\[[^\]]+\]/gu, "news")}`, {
          method,
          bare: true,
          headers: {
            "user-agent": "phis-ui/test",
            "x-phis-site-key": site.key,
            "x-phis-transport-door": getPhiTransportDoorMark(),
            "x-phis-transport-address": "203.0.113.10",
          },
          ...(method === "GET" || method === "HEAD" || method === "DELETE" ? {} : { body: {} }),
        }).catch((error: unknown) => ({ status: 0, body: String(error) }));
        if (answer.status !== 403) answered.push(`${method} ${route}: ${answer.status}`);
      }
    }
    expect(answered).toEqual([]);
    expect(asked).toBeGreaterThan(300);
  }, 60_000);

  it("asks for the scope, and then for the member's own right", async () => {
    const narrow = await token(people.builder, Read);
    const write = (value: string) => call(addonRequests.GET, "/api/site/admin/addon-requests", { headers: { "x-phis-member-token": value } });
    expect(await write(narrow.token)).toMatchObject({ status: 403, body: { code: "member_token_scope", neededScopeFlags: Settings } });
    // The scope covers it; the Builder is no Admin.
    const wide = await token(people.builder, Settings | Read | Structure);
    expect((await write(wide.token)).status).toBe(403);
    const admin = await token(people.admin, Settings);
    expect((await write(admin.token)).status).toBe(200);
  });

  it("ends with the last Core role, and does not come back with a new one", async () => {
    const made = await token(people.builder);
    await role(people.builder, PhiBaseRole.Author);
    expect((await asToken(made.token)).status).toBe(200);
    await role(people.builder, 0);
    expect((await asToken(made.token)).body).toMatchObject({ code: "member_token_invalid" });
    await role(people.builder, PhiBaseRole.Builder);
    expect((await asToken(made.token)).status).toBe(401);
  });

  it("ends with the account's sessions and with the membership", async () => {
    const first = await token(people.builder);
    const elsewhere = await token(people.builder, Read, other);
    await revokeUserSessionsForSite(people.builder, site.id);
    expect((await asToken(first.token)).status).toBe(401);
    expect((await asToken(elsewhere.token, other)).status).toBe(200);
    await revokeUserSessions(people.builder);
    expect((await asToken(elsewhere.token, other)).status).toBe(401);

    const leaver = await createPhiTestUser(site);
    await role(leaver, PhiBaseRole.Author);
    const made = await token(leaver);
    await pool.query(`DELETE FROM phis.user_site_memberships WHERE user_id = $1 AND site_id = $2`, [leaver, site.id]);
    expect((await asToken(made.token)).body).toMatchObject({ code: "member_token_invalid" });
  });

  it("keeps at most ten live tokens of one person on one Site", async () => {
    for (let index = 0; index < 10; index += 1) await token(people.builder);
    await expect(token(people.builder)).rejects.toThrow("too_many_tokens");
  });

  it("issues a token to staff with a second factor given now, and lists and revokes it", async () => {
    let session = await createUserSession({ userId: people.builder, siteId: site.id, authMethodKeys: ["password"] });
    const csrf = "c".repeat(32);
    const signedIn = (value: string) => ({
      cookie: `${SESSION_COOKIE_NAME}=${value}; ${CSRF_COOKIE_NAME}=${csrf}`, "x-csrf-token": csrf,
    });
    let own = signedIn(buildSessionCookieValue(session.id, session.secret));
    const create = (factor: unknown, extra: Record<string, unknown> = {}) => call(account.POST, "/api/v1/auth/account/tokens", {
      method: "POST", headers: own, body: { label: "agent", scopeFlags: Read, days: 7, factor, ...extra },
    });
    expect((await create({ method: "totp", code: "000000" }))).toMatchObject({ status: 409, body: { code: "second_factor_required" } });
    const factor = await createPendingTotpFactor({ userId: people.builder, siteId: site.id });
    const secret = Buffer.from(base32(factor.manualKey));
    await confirmPendingTotpFactor({ factorId: factor.id, userId: people.builder, siteId: site.id, code: createTotpCode(secret) });
    await upsertSiteAuthMethod({
      siteId: site.id, methodKey: "totp", stage: "second-factor", enabled: true, sortOrder: 10,
      presentation: {}, providerInstallationKey: null,
    });
    // Enrolled during this session, so it counts from the next sign-in on.
    expect((await create({ method: "totp", code: "000000" }))).toMatchObject({ status: 409, body: { code: "factor_too_new" } });
    session = await createUserSession({ userId: people.builder, siteId: site.id, authMethodKeys: ["password", "totp"] });
    own = signedIn(buildSessionCookieValue(session.id, session.secret));
    expect((await create({ method: "totp", code: "000000" }))).toMatchObject({ status: 401, body: { code: "factor_refused" } });
    expect((await create({ method: "recovery-code", code: "x" })).status).toBe(400);
    expect((await create({ method: "totp", code: "000000" }, { userId: 1 })).status).toBe(400);
    // The next step: the confirming code is spent.
    const made = await create({ method: "totp", code: createTotpCode(secret, Date.now() + 30_000) });
    expect(made.status).toBe(201);
    expect((await asToken(made.body.token)).status).toBe(200);
    // The account routes are the cookie's: a token opens none of them.
    const viaToken = await call(account.GET, "/api/v1/auth/account/tokens", { headers: { "x-phis-member-token": made.body.token } });
    expect(viaToken).toMatchObject({ status: 403, body: { code: "member_token_route" } });
    const list = await call(account.GET, "/api/v1/auth/account/tokens", { headers: own });
    expect(list.body.tokens.map((entry: { id: string }) => entry.id)).toEqual([made.body.view.id]);
    expect(list.body.allowedScopeFlags & Settings).toBe(0);

    const customer = await createUserSession({ userId: people.customer, siteId: site.id, authMethodKeys: ["password"] });
    const refused = await call(account.GET, "/api/v1/auth/account/tokens", {
      headers: signedIn(buildSessionCookieValue(customer.id, customer.secret)),
    });
    expect(refused).toMatchObject({ status: 403, body: { code: "staff_only" } });

    // The Admin sees whose it is and ends it.
    const admin = await createUserSession({ userId: people.admin, siteId: site.id, authMethodKeys: ["password"] });
    const asAdmin = signedIn(buildSessionCookieValue(admin.id, admin.secret));
    const all = await call(adminTokens.GET, "/api/site/admin/member-tokens", { headers: asAdmin });
    expect(all.body.tokens).toMatchObject([{ userId: people.builder, label: "agent" }]);
    const path = `/api/site/admin/member-tokens?id=${made.body.view.id}`;
    expect((await call(adminTokens.DELETE, path, { method: "DELETE", headers: asAdmin })).status).toBe(200);
    expect((await call(adminTokens.DELETE, path, { method: "DELETE", headers: asAdmin })).status).toBe(404);
    expect((await asToken(made.body.token)).status).toBe(401);
  });

  it("takes an Add-on request once, and closes it by withdrawal, refusal or fulfilment", async () => {
    const admin = await token(people.admin, Settings);
    const headersOf = { "x-phis-member-token": admin.token };
    const ask = (addonId: string) => call(addonRequests.POST, "/api/site/admin/addon-requests", {
      method: "POST", headers: headersOf, body: { addonId, note: "please" },
    });
    const first = await ask("@pgtest/support");
    expect(first).toMatchObject({ status: 201, body: { addonId: "@pgtest/support", flags: 0, name: null } });
    expect(await ask("@pgtest/support")).toMatchObject({ status: 409, body: { code: "already_requested" } });
    expect((await ask("not an id")).status).toBe(400);
    const withdraw = (id: string) => call(addonRequests.DELETE, `/api/site/admin/addon-requests?id=${id}`, {
      method: "DELETE", headers: headersOf,
    });
    expect((await withdraw(first.body.id)).status).toBe(200);
    expect(await withdraw(first.body.id)).toMatchObject({ status: 409, body: { code: "closed" } });
    expect((await withdraw(randomUUID())).status).toBe(404);

    const second = await ask("@pgtest/support");
    expect(await answerPhisSiteAddonRequestWithDb(pool, { id: second.body.id, text: "Next week.", decline: false })).toBe(true);
    expect(await fulfilPhisSiteAddonRequestsWithDb(pool, { siteId: site.id, addonId: "@pgtest/support" })).toBe(1);
    const third = await ask("@pgtest/support");
    expect(await answerPhisSiteAddonRequestWithDb(pool, { id: third.body.id, text: null, decline: true })).toBe(true);
    const list = await call(addonRequests.GET, "/api/site/admin/addon-requests", { headers: headersOf });
    expect(list.body.requests.map((entry: { flags: number }) => entry.flags).sort()).toEqual([1, 2, 4]);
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
