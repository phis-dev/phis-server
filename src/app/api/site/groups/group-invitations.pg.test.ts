import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PhiBaseRole } from "@phis/contracts/access";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import {
  addPhiTestGroupMember,
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  PHI_TEST_SITE_KEY_PREFIX,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../test/pg/harness";

/*
 * Invitations into Company and Project groups through the real guards and routes: who may invite, list and
 * revoke, the limits, accepting, leaving and the clean-up. Only the session read, the Site lookup, the CSRF
 * check, the outbox, the installed manifests and the Site's available providers are stood in for.
 */
const SHOP = "@pgtest/shopinvite";
const KEEPER = "@pgtest/keeperinvite";

const state = vi.hoisted(() => ({
  site: null as null | { id: number; key: string; name: string; defaultLocale: string; sourceLocale: string; timeZone: string },
  available: new Set<string>(),
  manifests: {} as Record<string, { manifest: unknown; flags: number }>,
  notify: [] as { occasion: string; recipient: Record<string, unknown>; params?: Record<string, unknown> }[],
}));

vi.mock("@/lib/api-v1-guard", () => ({ guardPhiTransportKey: async () => null, guardPhiTransportRequest: async () => null, guardApiV1: async () => null, readApiV1TokenMode: async () => null }));
vi.mock("@/lib/site-context", () => ({ resolveSiteFromHeaders: async () => state.site }));
vi.mock("@/lib/site-auth/authenticated-site-user", () => ({
  requireCsrfCheckedSite: async () => ({ ok: true, site: state.site }),
}));
vi.mock("@/lib/site-auth/attempt-limit", () => ({ checkAuthAttemptLimit: async () => null, tooManyAttemptsResponse: () => null }));
vi.mock("@/lib/form-config", () => ({ getSiteMailConfig: async () => ({ publicBaseUrl: "https://pgtest.invalid" }) }));
vi.mock("@/lib/notifications/enqueue", () => ({
  notifyPhiPerson: async (input: { occasion: string; recipient: Record<string, unknown>; params?: Record<string, unknown> }) => {
    state.notify.push(input);
    return "1";
  },
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: () => {}, normalizeLogThrowable: (error: unknown) => error }));
vi.mock("@/lib/addons/capability-snapshot", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/addons/capability-snapshot")>(),
  readAvailablePhisProviderIds: async () => new Set(state.available),
}));
vi.mock("@/lib/addons/installed", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/addons/installed")>(),
  getPhisAddonInstalledManifest: () => state.manifests,
}));
vi.mock("@/db/site-request-actor", () => ({
  getSiteRequestActorFromRequest: async (request: Request, siteId: number) => {
    const userId = Number(request.headers.get("x-pgtest-user"));
    if (!userId) return null;
    const { getEffectiveUserSiteAuthorization } = await import("@/db/user-site-memberships");
    return {
      session: { id: "pgtest", userId, siteId, lastSeenAt: new Date().toISOString() },
      siteRole: await getEffectiveUserSiteAuthorization(userId, siteId),
    };
  },
}));

import { forgetFinishedPhisGroupInvitations } from "@/db/maintenance.mts";
import { writePhiLadderGrant } from "@/db/ladder-grants.mts";
import { createPhisAddonSiteGroup } from "@/db/server-addon-groups.mts";
import { PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { resetRateLimitsForTest } from "@/lib/rate-limit";
import { DELETE as deleteMember, GET as groups } from "./route";
import { DELETE as revokeInvitation, GET as invitations, POST as invite } from "./invitations/route";
import { GET as invitationInfo } from "../../v1/auth/team-invitation/route";
import { POST as accept } from "../../v1/auth/team-invitation/accept/route";
import { DELETE as deleteMemberV1 } from "../../v1/groups/[groupId]/members/[userId]/route";

const configured = process.env.PHIS_PG_TEST === "1";
const { Member, Author, Editor, Manager } = { Member: 1, Author: 3, Editor: 7, Manager: 15 };

function manifestOf(addonId: string, groupWriter: Record<string, unknown>) {
  return {
    manifestVersion: 1, name: "Test Add-on", addonId, packageName: addonId, levels: 15, sourceLocale: "en",
    levelDescriptions: { member: "Read.", author: "Add.", editor: "Change.", manager: "Manage." },
    packageVersion: "0.1.0", serverAbi: "1", capabilities: [], serviceProviders: [], requiredCoreCapabilities: [],
    apiRoutes: [], hooks: [], jobs: [], settings: [], schema: null, queries: null, migrationVersion: 1, groupWriter,
  };
}

async function call(
  handler: (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>,
  actor: number,
  path: string,
  init: { method?: string; body?: unknown; params?: Record<string, string> } = {},
) {
  const response = await handler(new NextRequest(`https://site.test${path}`, {
    method: init.method ?? "GET",
    headers: { "x-pgtest-user": String(actor), "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }), { params: Promise.resolve(init.params ?? {}) as Promise<never> });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

describe.skipIf(!configured)("invitations into Company and Project groups on the database", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let elsewhere: PhiTestSite;
  const people = { admin: 0, maintainer: 0, manager: 0, projectManager: 0, member: 0, shopManager: 0 };
  let company = 0;
  let project = 0;
  let firm = 0;
  let kept = 0;

  const fresh = () => `${PHI_TEST_SITE_KEY_PREFIX}gi-${process.pid}-${Math.random().toString(36).slice(2)}@example.invalid`;
  async function addressOf(userId: number) {
    const { rows } = await pool.query<{ email_normalized: string }>(
      `SELECT email_normalized FROM phis.user_emails WHERE user_id = $1`, [userId]);
    return rows[0]!.email_normalized;
  }
  async function rowsOf(groupId: number, userId: number) {
    const { rows } = await pool.query<{ source_provider_id: string; source_connection_key: string; membership_flags: number }>(
      `SELECT source_provider_id, source_connection_key, membership_flags FROM phis.site_group_members
       WHERE group_id = $1 AND user_id = $2 ORDER BY source_connection_key`,
      [groupId, userId],
    );
    return rows;
  }
  const send = (actor: number, groupId: number, email: string, level = Member) =>
    call(invite, actor, "/x", { method: "POST", body: { groupId, email, level } });
  const tokenOf = () => new URL(String(state.notify.at(-1)?.params?.verificationUrl)).searchParams.get("token")!;
  const acceptToken = (token: string) => call(accept, 0, "/x", { method: "POST", body: { token } });
  /** Invites and answers the token the mail carries. */
  async function invited(groupId: number, email: string, level = Member) {
    resetRateLimitsForTest();
    expect((await send(people.admin, groupId, email, level)).body).toEqual({ status: "sent" });
    return tokenOf();
  }

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("invitations");
    elsewhere = await createPhiTestSite("invitations-b");
    state.site = { id: site.id, key: site.key, name: site.key, defaultLocale: "en", sourceLocale: "en", timeZone: "UTC" };
    state.available = new Set([SHOP, KEEPER]);
    state.manifests = {
      [SHOP]: { manifest: manifestOf(SHOP, { requires: [{ ladder: SHOP, minLevel: "manager" }], members: "site" }), flags: 1 },
      [KEEPER]: { manifest: manifestOf(KEEPER, { requires: [{ ladder: KEEPER, minLevel: "manager" }] }), flags: 1 },
    };
    for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createPhiTestUser(site);
    for (const [userId, flags] of [[people.admin, PhiBaseRole.Admin], [people.maintainer, PhiBaseRole.Maintainer], [people.shopManager, PhiBaseRole.Staff]] as const) {
      await pool.query(
        `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
        [userId, site.id, PHI_CORE_ROLE_PROVIDER_ID, flags],
      );
    }
    for (const addonId of [SHOP, KEEPER]) {
      await pool.query(
        `INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
         VALUES ($1, $1, '0.1.0', '1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`,
        [addonId],
      );
    }
    await writePhiLadderGrant(pool, {
      siteId: site.id, userId: people.shopManager, grant: { ladder: SHOP, level: 15, duties: 0 }, grantedByUserId: null,
    });
    company = await createPhiTestGroup(site, "acme", PhiSiteGroupKind.Company);
    project = await createPhiTestGroup(site, "apollo", PhiSiteGroupKind.Project);
    firm = (await createPhisAddonSiteGroup(pool, { addonId: SHOP, siteId: site.id, key: "firm", name: "Firm", kind: 2, providers: () => [] })).groupId;
    kept = (await createPhisAddonSiteGroup(pool, { addonId: KEEPER, siteId: site.id, key: "kept", name: "Kept", kind: 2, providers: () => [] })).groupId;
    await addPhiTestGroupMember({ site, groupId: company, userId: people.manager, membershipFlags: Manager });
    await addPhiTestGroupMember({ site, groupId: project, userId: people.projectManager, membershipFlags: Manager });
    await addPhiTestGroupMember({ site, groupId: company, userId: people.member, membershipFlags: Member });
    await addPhiTestGroupMember({ site, groupId: kept, userId: people.manager, membershipFlags: Manager });
  });

  beforeEach(() => {
    state.notify = [];
    resetRateLimitsForTest();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM phis.site_groups WHERE provider_id = ANY($1::varchar[])`, [[SHOP, KEEPER]]);
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE ladder_key = $1`, [SHOP]);
    await dropPhiTestSites();
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = ANY($1::varchar[])`, [[SHOP, KEEPER]]);
    await closePhiTestPool();
  });

  describe("who may invite, list and revoke", () => {
    it("lets the Company's or Project's Manager, a delegate, Maintainer and Admin, with the group mail", async () => {
      for (const [actor, groupId] of [
        [people.manager, company], [people.projectManager, project], [people.shopManager, firm],
        [people.maintainer, company], [people.admin, project],
      ] as const) {
        const email = fresh();
        expect(await send(actor, groupId, email, Editor)).toMatchObject({ status: 200, body: { status: "sent" } });
        expect(state.notify.at(-1)).toMatchObject({ occasion: "group_invitation", recipient: { address: email } });
        const listed = (await call(invitations, actor, `/x?groupId=${groupId}`)).body.invitations;
        const open = listed.find((entry: { email: string }) => entry.email === email);
        expect(open).toMatchObject({ level: Editor, state: "sent" });
        expect((await call(revokeInvitation, actor, `/x?groupId=${groupId}&id=${open.id}`, { method: "DELETE" })).body)
          .toEqual({ id: open.id, state: "revoked" });
      }
    });

    it("answers a known and an unknown address alike, and never takes the Manager level", async () => {
      const known = await send(people.manager, company, await addressOf(people.maintainer));
      const unknown = await send(people.manager, company, fresh());
      expect(known.body).toEqual(unknown.body);
      expect((await send(people.manager, company, fresh(), Manager)).status).toBe(400);
    });

    it("refuses a plain member, another group's Manager, and a group whose members the Add-on writes", async () => {
      expect((await send(people.member, company, fresh())).status).toBe(403);
      expect((await send(people.projectManager, company, fresh())).status).toBe(403);
      expect((await call(invitations, people.member, `/x?groupId=${company}`)).status).toBe(403);
      for (const answer of [
        await send(people.manager, kept, fresh()),
        await send(people.admin, kept, fresh()),
        await call(invitations, people.manager, `/x?groupId=${kept}`),
        await call(revokeInvitation, people.manager, `/x?groupId=${kept}&id=1`, { method: "DELETE" }),
      ]) {
        expect(answer).toMatchObject({ status: 409, body: { error: "membership_refused" } });
      }
      expect(state.notify).toEqual([]);
    });

    it("says in the abilities and the list who invites and who adds directly", async () => {
      expect((await call(groups, people.manager, `/x?groupId=${company}`)).body.group.can).toMatchObject({ invite: true, add: false, members: true });
      expect((await call(groups, people.maintainer, `/x?groupId=${company}`)).body.group.can).toMatchObject({ invite: true, add: true });
      const mine = (await call(groups, people.manager, "/x?scope=mine")).body.rows;
      expect(mine.find((row: { id: number }) => row.id === company)).toMatchObject({ manages: true, adds: false });
      const all = (await call(groups, people.maintainer, "/x?scope=site")).body.rows;
      expect(all.find((row: { id: number }) => row.id === company)).toMatchObject({ manages: true, adds: true });
    });
  });

  describe("limits", () => {
    it("takes three a day per group and address and twenty an hour per inviter", async () => {
      const email = fresh();
      for (let index = 0; index < 3; index += 1) expect((await send(people.manager, company, email)).status).toBe(200);
      const refused = await send(people.admin, company, email.toUpperCase());
      expect(refused).toMatchObject({ status: 429, body: { error: "too_many_invitations" } });
      expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
      // The same address into another group is another count.
      expect((await send(people.admin, project, email)).status).toBe(200);
      resetRateLimitsForTest();
      for (let index = 0; index < 20; index += 1) expect((await send(people.manager, company, fresh())).status).toBe(200);
      expect((await send(people.manager, company, fresh())).body.error).toBe("too_many_invitations");
      expect((await send(people.admin, company, fresh())).status).toBe(200);
    });
  });

  describe("accepting", () => {
    it("makes an account of the Site a member at once at the invited level, once", async () => {
      const userId = await createPhiTestUser(site);
      const token = await invited(company, await addressOf(userId), Author);
      expect((await call(invitationInfo, 0, `/x?token=${token}`)).body).toEqual({ ok: true, status: "open", preview: { company: "acme" } });
      const answers = await Promise.all([acceptToken(token), acceptToken(token)]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      expect(answers.find((answer) => answer.status === 200)!.body).toEqual({ outcome: "joined", groupId: company });
      expect(await rowsOf(company, userId)).toEqual([
        { source_provider_id: "@phis/server/core", source_connection_key: "local", membership_flags: Author },
      ]);
    });

    it("asks to register first, creates nothing and stays open; the same link works afterwards", async () => {
      const email = fresh();
      const token = await invited(project, email);
      for (const answer of [await call(invitationInfo, 0, `/x?token=${token}`), await acceptToken(token)]) {
        expect(answer).toMatchObject({ status: 409, body: { ok: false, code: "account_required" } });
      }
      expect((await pool.query(`SELECT 1 FROM phis.user_emails WHERE email_normalized = $1`, [email])).rowCount).toBe(0);
      const userId = await createPhiTestUser(site);
      await pool.query(`UPDATE phis.user_emails SET email_normalized = $2 WHERE user_id = $1`, [userId, email]);
      expect((await call(invitationInfo, 0, `/x?token=${token}`)).body.preview).toEqual({ project: "apollo" });
      expect((await acceptToken(token)).body).toEqual({ outcome: "joined", groupId: project });
    });

    it("answers an account of another Site and a disabled one the same way", async () => {
      const stranger = await createPhiTestUser(elsewhere);
      const disabled = await createPhiTestUser(site);
      await pool.query(`UPDATE phis.user_accounts SET flags = flags | $2 WHERE id = $1`, [disabled, PhiUserAccountFlag.Disabled]);
      for (const userId of [stranger, disabled]) {
        const token = await invited(company, await addressOf(userId));
        expect((await acceptToken(token)).body.code).toBe("account_required");
        expect(await rowsOf(company, userId)).toEqual([]);
      }
    });

    it("keeps a direct member's level and gives somebody nested a row of their own, under the group's provider", async () => {
      const token = await invited(company, await addressOf(people.member), Editor);
      expect((await acceptToken(token)).status).toBe(200);
      expect((await rowsOf(company, people.member)).map((row) => row.membership_flags)).toEqual([Member]);

      const nested = await createPhiTestUser(site);
      await pool.query(
        `INSERT INTO phis.site_group_members (group_id, user_id, site_id, source_provider_id, source_connection_key,
           source_binding_or_assertion_key, membership_flags)
         VALUES ($1, $2, $3, $4, 'nested', 'pgtest', $5)`,
        [firm, nested, site.id, SHOP, Member],
      );
      const nestedToken = await invited(firm, await addressOf(nested), Author);
      expect((await acceptToken(nestedToken)).status).toBe(200);
      expect(await rowsOf(firm, nested)).toContainEqual(
        { source_provider_id: SHOP, source_connection_key: "local", membership_flags: Author },
      );
    });

    it("takes nobody into a retired group or one whose Add-on is not available", async () => {
      const userId = await createPhiTestUser(site);
      const retiring = await createPhiTestGroup(site, "gone", PhiSiteGroupKind.Project);
      const retiredToken = await invited(retiring, await addressOf(userId));
      const addonToken = await invited(firm, await addressOf(userId));
      await pool.query(`UPDATE phis.site_groups SET retired_at = NOW() WHERE id = $1`, [retiring]);
      state.available = new Set([KEEPER]);
      try {
        for (const token of [retiredToken, addonToken]) {
          expect((await call(invitationInfo, 0, `/x?token=${token}`)).body.code).toBe("closed");
          expect((await acceptToken(token)).body.code).toBe("group_retired");
        }
      } finally {
        state.available = new Set([SHOP, KEEPER]);
      }
      expect(await rowsOf(firm, userId)).toEqual([]);
    });
  });

  describe("leaving", () => {
    it("lets a member of a Company leave, on both routes, and not its Manager", async () => {
      for (const [remove, path, params] of [
        [deleteMember, (id: number) => `/x?groupId=${company}&userId=${id}`, () => ({})],
        [deleteMemberV1, () => "/x", (id: number) => ({ groupId: String(company), userId: String(id) })],
      ] as const) {
        const userId = await createPhiTestUser(site);
        await addPhiTestGroupMember({ site, groupId: company, userId, membershipFlags: Editor });
        // Not another member's row.
        expect((await call(remove, userId, path(people.member), { method: "DELETE", params: params(people.member) })).status).toBe(403);
        expect((await call(remove, userId, path(userId), { method: "DELETE", params: params(userId) })).status).toBe(200);
      }
      expect((await call(deleteMember, people.manager, `/x?groupId=${company}&userId=${people.manager}`, { method: "DELETE" })).body.error)
        .toBe("manager_level_forbidden");
    });
  });

  describe("clean-up", () => {
    it("deletes finished invitations 30 days after they ended, and nothing open or waiting", async () => {
      const group = await createPhiTestGroup(site, "old", PhiSiteGroupKind.Project);
      const insert = async (label: string, invitationState: number, updatedDays: number, expiresDays: number) => {
        await pool.query(
          `INSERT INTO phis.site_group_invitations (site_id, group_id, token_hash, email_normalized, level, state, updated_at, expires_at)
           VALUES ($1, $2, encode(sha256(convert_to($3 || random()::text, 'UTF8')), 'hex'), $3, 1, $4,
                   NOW() - make_interval(days => $5), NOW() - make_interval(days => $6))`,
          [site.id, group, label, invitationState, updatedDays, expiresDays],
        );
      };
      for (const invitationState of [2, 4, 5, 6]) await insert(`old-${invitationState}`, invitationState, 31, 40);
      await insert("old-expired", 1, 40, 31);
      await insert("recent-joined", 2, 29, 40);
      await insert("recent-expired", 1, 40, 29);
      await insert("open", 1, 0, -7);
      await insert("waiting", 3, 90, 80);
      await forgetFinishedPhisGroupInvitations(pool);
      const { rows } = await pool.query<{ email_normalized: string }>(
        `SELECT email_normalized FROM phis.site_group_invitations WHERE group_id = $1 ORDER BY 1`, [group]);
      expect(rows.map((row) => row.email_normalized)).toEqual(["open", "recent-expired", "recent-joined", "waiting"]);
    });
  });
});
