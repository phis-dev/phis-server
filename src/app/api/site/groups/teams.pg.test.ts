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
 * Groups by kind, candidates, and Team invitations, through the real guards: only the session read, the Site
 * lookup, the CSRF check and the outbox are stood in for. Who the actor is comes from a header, and their
 * authorization is read from the database as a request reads it (`getEffectiveUserSiteAuthorization`).
 */
const state = vi.hoisted(() => ({
  site: null as null | { id: number; key: string; name: string; defaultLocale: string; sourceLocale: string; timeZone: string },
  notify: [] as { occasion: string; recipient: Record<string, unknown>; params?: Record<string, unknown> }[],
}));

vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null, readApiV1TokenMode: async () => null }));
vi.mock("@/lib/site-context", () => ({ requireSiteFromRequest: async () => state.site }));
vi.mock("@/lib/site-auth/authenticated-site-user", () => ({
  requireCsrfCheckedSite: async () => ({ ok: true, site: state.site }),
}));
vi.mock("@/lib/site-auth/attempt-limit", () => ({ checkAuthAttemptLimit: async () => null, tooManyAttemptsResponse: () => null }));
vi.mock("@/lib/site-auth/password-method", () => ({ isSitePasswordMethodEnabled: async () => true }));
vi.mock("@/lib/form-config", () => ({ getSiteMailConfig: async () => ({ publicBaseUrl: "https://pgtest.invalid" }) }));
vi.mock("@/lib/notifications/enqueue", () => ({
  notifyPhiPerson: async (input: { occasion: string; recipient: Record<string, unknown>; params?: Record<string, unknown> }) => {
    state.notify.push(input);
    return "1";
  },
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: () => {}, normalizeLogThrowable: (error: unknown) => error }));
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

import { PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import { GET as groups, PATCH as patchGroup, POST as createGroup, PUT as putMember, DELETE as deleteMember } from "./route";
import { GET as candidates } from "./candidates/route";
import { DELETE as revokeInvitation, GET as invitations, POST as invite } from "./invitations/route";
import { GET as requests, POST as decide } from "./requests/route";
import { GET as invitationInfo } from "../../v1/auth/team-invitation/route";
import { POST as accept } from "../../v1/auth/team-invitation/accept/route";
import { PUT as putMemberV1 } from "../../v1/groups/[groupId]/members/[userId]/route";

const configured = process.env.PHIS_PG_TEST === "1";
const { Member, Author, Editor, Manager } = { Member: 1, Author: 3, Editor: 7, Manager: 15 };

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
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

describe.skipIf(!configured)("groups by kind, candidates and Team invitations on the database", () => {
  let pool: Pool;
  let site: PhiTestSite;
  const people = { admin: 0, maintainer: 0, teamManager: 0, staff: 0, staffToo: 0, customer: 0, companyManager: 0, colleague: 0 };
  let team = 0;
  let company = 0;

  async function role(userId: number, flags: number) {
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, site_id, provider_id) DO UPDATE SET role_flags = EXCLUDED.role_flags`,
      [userId, site.id, PHI_CORE_ROLE_PROVIDER_ID, flags],
    );
  }
  async function level(groupId: number, userId: number) {
    const { rows } = await pool.query<{ flags: number | null }>(
      `SELECT bit_or(membership_flags)::int AS flags FROM phis.site_group_members WHERE group_id = $1 AND user_id = $2`,
      [groupId, userId],
    );
    return rows[0]?.flags ?? 0;
  }
  const tokenOf = (index = -1) => {
    const url = String(state.notify.at(index)?.params?.verificationUrl ?? "");
    return new URL(url).searchParams.get("token") ?? "";
  };

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("teams");
    state.site = { id: site.id, key: site.key, name: site.key, defaultLocale: "en", sourceLocale: "en", timeZone: "UTC" };
    for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createPhiTestUser(site);
    await role(people.admin, PhiBaseRole.Admin);
    await role(people.maintainer, PhiBaseRole.Maintainer);
    await role(people.teamManager, PhiBaseRole.Staff);
    await role(people.staff, PhiBaseRole.Staff);
    await role(people.staffToo, PhiBaseRole.Supporter);
    team = await createPhiTestGroup(site, "team-ops", PhiSiteGroupKind.Team);
    company = await createPhiTestGroup(site, "vendor-acme", PhiSiteGroupKind.Company);
    await addPhiTestGroupMember({ site, groupId: team, userId: people.teamManager, membershipFlags: Manager });
    await addPhiTestGroupMember({ site, groupId: company, userId: people.companyManager, membershipFlags: Manager });
    const elsewhere = await createPhiTestGroup(site, "shared-project", PhiSiteGroupKind.Project);
    await addPhiTestGroupMember({ site, groupId: elsewhere, userId: people.companyManager, membershipFlags: Member });
    await addPhiTestGroupMember({ site, groupId: elsewhere, userId: people.colleague, membershipFlags: Member });
  });

  beforeEach(() => {
    state.notify = [];
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  describe("creating", () => {
    it("lets a Maintainer create a Team, a Team's Manager a Project they then manage, nobody else either", async () => {
      expect((await call(createGroup, people.maintainer, "/x", { method: "POST", body: { key: "team-new", name: "New", kind: 1 } })).status).toBe(201);
      const project = await call(createGroup, people.teamManager, "/x", { method: "POST", body: { key: "proj-a", name: "A", kind: 3 } });
      expect(project.status).toBe(201);
      expect(await level(project.body.group.id, people.teamManager)).toBe(Manager);
      expect((await call(createGroup, people.teamManager, "/x", { method: "POST", body: { key: "team-b", name: "B", kind: 1 } })).body.error)
        .toBe("group_create_forbidden");
      expect((await call(createGroup, people.teamManager, "/x", { method: "POST", body: { key: "co-b", name: "B", kind: 2 } })).status).toBe(403);
      expect((await call(createGroup, people.staff, "/x", { method: "POST", body: { key: "proj-c", name: "C", kind: 3 } })).status).toBe(403);
    });
  });

  describe("a Team's members", () => {
    it("keeps a Maintainer out of a Team's members, and lets the Admin in", async () => {
      const refused = await call(putMember, people.maintainer, `/x?groupId=${team}&userId=${people.staff}`, { method: "PUT", body: { membershipFlags: Member } });
      expect(refused).toMatchObject({ status: 403, body: { error: "team_members_admin_only" } });
      expect((await call(putMember, people.admin, `/x?groupId=${team}&userId=${people.customer}`, { method: "PUT", body: { membershipFlags: Member } })).status).toBe(200);
      expect(await level(team, people.customer)).toBe(Member);
      expect((await call(deleteMember, people.admin, `/x?groupId=${team}&userId=${people.customer}`, { method: "DELETE" })).status).toBe(200);
    });

    it("lets the Team Manager admit a Staff account up to Editor, a Maintainer too, and no customer", async () => {
      expect((await call(putMember, people.teamManager, `/x?groupId=${team}&userId=${people.staff}`, { method: "PUT", body: { membershipFlags: Editor } })).status).toBe(200);
      expect((await call(putMember, people.teamManager, `/x?groupId=${team}&userId=${people.maintainer}`, { method: "PUT", body: { membershipFlags: Author } })).status).toBe(200);
      expect((await call(putMember, people.teamManager, `/x?groupId=${team}&userId=${people.customer}`, { method: "PUT", body: { membershipFlags: Member } })).body.error)
        .toBe("not_staff");
      expect((await call(putMember, people.teamManager, `/x?groupId=${team}&userId=${people.staff}`, { method: "PUT", body: { membershipFlags: Manager } })).body.error)
        .toBe("manager_level_forbidden");
      // The same rules on the provider-neutral route.
      expect((await call(putMemberV1, people.teamManager, "/x", {
        method: "PUT", body: { membershipFlags: Member }, params: { groupId: String(team), userId: String(people.customer) },
      })).body.error).toBe("not_staff");
    });

    it("lets nobody change themselves, and anybody leave", async () => {
      expect((await call(putMember, people.teamManager, `/x?groupId=${team}&userId=${people.teamManager}`, { method: "PUT", body: { membershipFlags: Editor } })).body.error)
        .toBe("self");
      expect((await call(putMember, people.admin, `/x?groupId=${team}&userId=${people.admin}`, { method: "PUT", body: { membershipFlags: Member } })).body.error)
        .toBe("self");
      expect((await call(deleteMember, people.maintainer, `/x?groupId=${team}&userId=${people.maintainer}`, { method: "DELETE" })).status).toBe(200);
      expect(await level(team, people.maintainer)).toBe(0);
    });

    it("reports per kind what the actor may do", async () => {
      const asMaintainer = await call(groups, people.maintainer, `/x?groupId=${team}`);
      expect(asMaintainer.body.group).toMatchObject({ kind: 1, manages: false, can: { members: false, rename: true, retire: true, invite: false } });
      const asManager = await call(groups, people.teamManager, `/x?groupId=${team}`);
      expect(asManager.body.group).toMatchObject({ manages: true, can: { members: true, invite: true, rename: false, retire: false } });
    });

    it("lets a Maintainer rename and retire a Team, its Manager neither, and reactivating one with grants is the Admin's", async () => {
      expect((await call(patchGroup, people.teamManager, `/x?groupId=${team}`, { method: "PATCH", body: { name: "Ops" } })).status).toBe(403);
      expect((await call(patchGroup, people.maintainer, `/x?groupId=${team}`, { method: "PATCH", body: { name: "Operations" } })).body.group)
        .toMatchObject({ name: "Operations", key: "team-ops" });
      expect((await call(patchGroup, people.teamManager, `/x?groupId=${team}`, { method: "PATCH", body: { retired: true } })).status).toBe(403);
      await pool.query(`INSERT INTO phis.site_team_core_roles (group_id, site_id, role_flags) VALUES ($1, $2, $3)`, [team, site.id, PhiBaseRole.Supporter]);
      expect((await call(patchGroup, people.maintainer, `/x?groupId=${team}`, { method: "PATCH", body: { retired: true } })).status).toBe(200);
      expect((await call(patchGroup, people.maintainer, `/x?groupId=${team}`, { method: "PATCH", body: { retired: false } })).body.error)
        .toBe("reactivate_admin_only");
      expect((await call(patchGroup, people.admin, `/x?groupId=${team}`, { method: "PATCH", body: { retired: false } })).status).toBe(200);
      await pool.query(`DELETE FROM phis.site_team_core_roles WHERE group_id = $1`, [team]);
    });

    it("keeps 'show company' on for a Team and a Company, and lets only a Project's Manager switch it off", async () => {
      const flagOf = async (groupId: number) =>
        (await pool.query<{ flags: number }>(`SELECT flags FROM phis.site_groups WHERE id = $1`, [groupId])).rows[0]!.flags & 1;
      for (const [group, who] of [[team, people.admin], [company, people.maintainer]] as const) {
        const refused = await call(patchGroup, who, `/x?groupId=${group}`, { method: "PATCH", body: { showMemberCompany: false } });
        expect(refused.status).toBe(409);
        expect(refused.body.error).toBe("group_flag_fixed");
        expect((await call(patchGroup, who, `/x?groupId=${group}`, { method: "PATCH", body: { showMemberCompany: true } })).status).toBe(200);
        expect(await flagOf(group)).toBe(1);
        // Another switch never takes it away.
        await call(patchGroup, who, `/x?groupId=${group}`, { method: "PATCH", body: { threads: true } });
        expect(await flagOf(group)).toBe(1);
      }
      const made = await call(createGroup, people.maintainer, "/x", { method: "POST", body: { key: "proj-flag", name: "Flag", kind: 3 } });
      expect(await flagOf(made.body.group.id)).toBe(1);
      const off = await call(patchGroup, people.maintainer, `/x?groupId=${made.body.group.id}`, { method: "PATCH", body: { showMemberCompany: false } });
      expect(off.status).toBe(200);
      expect(await flagOf(made.body.group.id)).toBe(0);
      const madeTeam = await call(createGroup, people.maintainer, "/x", { method: "POST", body: { key: "team-flag", name: "Flag", kind: 1 } });
      expect(await flagOf(madeTeam.body.group.id)).toBe(1);
    });

    it("keeps a Company administered as before: the Maintainer writes it", async () => {
      expect((await call(putMember, people.maintainer, `/x?groupId=${company}&userId=${people.customer}`, { method: "PUT", body: { membershipFlags: Editor } })).status).toBe(200);
      expect((await call(deleteMember, people.maintainer, `/x?groupId=${company}&userId=${people.customer}`, { method: "DELETE" })).status).toBe(200);
    });
  });

  describe("candidates", () => {
    const ids = (body: { rows: { userId: number }[] }) => body.rows.map((row) => row.userId);

    it("answers a Team Manager Staff accounts only, never themselves", async () => {
      const found = ids((await call(candidates, people.teamManager, `/x?groupId=${team}&limit=50`)).body);
      expect(found).toEqual(expect.arrayContaining([people.staff, people.staffToo, people.admin, people.maintainer]));
      expect(found).not.toContain(people.customer);
      expect(found).not.toContain(people.teamManager);
    });

    it("answers a Maintainer nothing for a Team, and a Company's Manager only contacts and an exact address", async () => {
      expect((await call(candidates, people.maintainer, `/x?groupId=${team}`)).body.error).toBe("team_members_admin_only");
      const contacts = ids((await call(candidates, people.companyManager, `/x?groupId=${company}&limit=50`)).body);
      expect(contacts).toContain(people.colleague);
      expect(contacts).not.toContain(people.customer);
      const { rows } = await pool.query<{ email_normalized: string }>(`SELECT email_normalized FROM phis.user_emails WHERE user_id = $1`, [people.customer]);
      const exact = ids((await call(candidates, people.companyManager, `/x?groupId=${company}&q=${encodeURIComponent(rows[0]!.email_normalized)}`)).body);
      expect(exact).toEqual([people.customer]);
      const partial = ids((await call(candidates, people.companyManager, `/x?groupId=${company}&q=${encodeURIComponent(rows[0]!.email_normalized.slice(0, 12))}`)).body);
      expect(partial).not.toContain(people.customer);
      expect((await call(candidates, people.companyManager, "/x")).status).toBe(400);
    });
  });

  describe("invitations", () => {
    const fresh = () => `${PHI_TEST_SITE_KEY_PREFIX}invite-${process.pid}-${Math.random().toString(36).slice(2)}@example.invalid`;

    it("answers every invitation 'sent', by the Team Manager or the Admin only, into Teams only", async () => {
      const answer = await call(invite, people.teamManager, "/x", { method: "POST", body: { groupId: team, email: fresh(), level: Editor } });
      expect(answer).toEqual({ status: 200, body: { status: "sent" } });
      expect(state.notify[0]).toMatchObject({ occasion: "team_invitation", params: { teamName: "Operations" } });
      expect(state.notify[0]!.recipient).toHaveProperty("address");
      const existing = await pool.query<{ email_normalized: string }>(`SELECT email_normalized FROM phis.user_emails WHERE user_id = $1`, [people.customer]);
      expect((await call(invite, people.teamManager, "/x", { method: "POST", body: { groupId: team, email: existing.rows[0]!.email_normalized, level: Member } })).body)
        .toEqual({ status: "sent" });
      expect((await call(invite, people.maintainer, "/x", { method: "POST", body: { groupId: team, email: fresh(), level: Member } })).status).toBe(403);
      expect((await call(invite, people.admin, "/x", { method: "POST", body: { groupId: company, email: fresh(), level: Member } })).body.error).toBe("not_a_team");
      expect((await call(invite, people.teamManager, "/x", { method: "POST", body: { groupId: team, email: fresh(), level: Manager } })).status).toBe(400);
    });

    it("makes a new address a Staff account in the Team, sends it the password mail, and takes the token once", async () => {
      const email = fresh();
      expect((await call(invite, people.teamManager, "/x", { method: "POST", body: { groupId: team, email, level: Author } })).body).toEqual({ status: "sent" });
      const token = tokenOf();
      expect((await call(invitationInfo, 0, `/x?token=${token}`)).body).toEqual({ ok: true, status: "open", preview: { team: "Operations" } });
      state.notify = [];
      expect((await call(accept, 0, "/x", { method: "POST", body: { token } })).body).toEqual({ outcome: "joined", groupId: team });
      const { rows } = await pool.query<{ user_id: number }>(`SELECT user_id FROM phis.user_emails WHERE email_normalized = $1`, [email]);
      const userId = rows[0]!.user_id;
      expect(await level(team, userId)).toBe(Author);
      const claim = await pool.query<{ role_flags: number }>(
        `SELECT role_flags FROM phis.user_site_role_claims WHERE user_id = $1 AND site_id = $2`, [userId, site.id]);
      expect(claim.rows[0]!.role_flags).toBe(PhiBaseRole.Staff);
      expect(state.notify.map((entry) => entry.occasion)).toEqual(["password_reset"]);
      expect((await call(accept, 0, "/x", { method: "POST", body: { token } })).body.error).toBe("invitation_used");
      expect((await call(invitationInfo, 0, `/x?token=${token}`))).toMatchObject({ status: 409, body: { ok: false, code: "closed" } });
      expect((await call(accept, 0, "/x", { method: "POST", body: { token } })).body).toMatchObject({ ok: false, code: "invitation_used" });
    });

    it("lets an existing Staff account join, keeps an existing member's level, and refuses an expired link", async () => {
      const { rows } = await pool.query<{ email_normalized: string }>(`SELECT email_normalized FROM phis.user_emails WHERE user_id = $1`, [people.staffToo]);
      await call(invite, people.admin, "/x", { method: "POST", body: { groupId: team, email: rows[0]!.email_normalized, level: Member } });
      expect((await call(accept, 0, "/x", { method: "POST", body: { token: tokenOf() } })).body).toEqual({ outcome: "joined", groupId: team });
      expect(await level(team, people.staffToo)).toBe(Member);
      await call(invite, people.admin, "/x", { method: "POST", body: { groupId: team, email: rows[0]!.email_normalized, level: Editor } });
      expect((await call(accept, 0, "/x", { method: "POST", body: { token: tokenOf() } })).body.outcome).toBe("joined");
      expect(await level(team, people.staffToo)).toBe(Member);

      await call(invite, people.admin, "/x", { method: "POST", body: { groupId: team, email: fresh(), level: Member } });
      const expired = tokenOf();
      await pool.query(`UPDATE phis.site_team_invitations SET expires_at = NOW() - INTERVAL '1 minute' WHERE group_id = $1 AND state = 1`, [team]);
      expect((await call(accept, 0, "/x", { method: "POST", body: { token: expired } }))).toMatchObject({ status: 410, body: { code: "invitation_expired" } });
      expect((await call(invitationInfo, 0, `/x?token=${expired}`))).toMatchObject({ status: 410, body: { ok: false, code: "expired" } });
      expect((await call(accept, 0, "/x", { method: "POST", body: { token: "0".repeat(64) } }))).toMatchObject({ status: 404, body: { code: "invitation_unknown" } });
      expect((await call(invitationInfo, 0, `/x?token=${"0".repeat(64)}`)).body).toMatchObject({ ok: false, code: "invitation_unknown" });
      expect((await call(invitationInfo, 0, "/x?token=nope")).body).toMatchObject({ ok: false, code: "invalid_token" });
      expect((await call(accept, 0, "/x", { method: "POST", body: { token: "nope" } })).body).toMatchObject({ ok: false, code: "invalid_token" });
    });

    it("turns a customer's acceptance into a request the Maintainer decides, never the person themselves", async () => {
      const { rows } = await pool.query<{ email_normalized: string }>(`SELECT email_normalized FROM phis.user_emails WHERE user_id = $1`, [people.customer]);
      expect((await call(invite, people.teamManager, "/x", { method: "POST", body: { groupId: team, email: rows[0]!.email_normalized, level: Editor } })).body).toEqual({ status: "sent" });
      const token = tokenOf();
      state.notify = [];
      expect((await call(accept, 0, "/x", { method: "POST", body: { token } })).body).toEqual({ outcome: "requested" });
      expect(await level(team, people.customer)).toBe(0);
      expect(state.notify.map((entry) => entry.occasion).sort()).toEqual(["team_join_requested", "team_join_requested"]);

      expect((await call(requests, people.teamManager, "/x")).status).toBe(403);
      const open = (await call(requests, people.maintainer, "/x")).body.requests;
      expect(open).toEqual([expect.objectContaining({ groupId: team, userId: people.customer, level: Editor, email: rows[0]!.email_normalized })]);
      const listed = (await call(invitations, people.teamManager, `/x?groupId=${team}`)).body.invitations;
      expect(listed.find((entry: { id: number }) => entry.id === open[0].id).state).toBe("requested");

      expect((await call(decide, people.customer, `/x?id=${open[0].id}`, { method: "POST", body: { decision: "approve" } })).status).toBe(403);
      expect((await call(decide, people.maintainer, `/x?id=${open[0].id}`, { method: "POST", body: { decision: "approve" } })).body)
        .toEqual({ id: open[0].id, state: "approved" });
      expect(await level(team, people.customer)).toBe(Editor);
      const claim = await pool.query<{ role_flags: number }>(
        `SELECT role_flags FROM phis.user_site_role_claims WHERE user_id = $1 AND site_id = $2`, [people.customer, site.id]);
      expect(claim.rows[0]!.role_flags & PhiBaseRole.Staff).toBe(PhiBaseRole.Staff);
      expect((await call(decide, people.maintainer, `/x?id=${open[0].id}`, { method: "POST", body: { decision: "decline" } })).status).toBe(404);
    });

    it("withdraws an open invitation, only of the Team named", async () => {
      await call(invite, people.teamManager, "/x", { method: "POST", body: { groupId: team, email: fresh(), level: Member } });
      const token = tokenOf();
      const listed = (await call(invitations, people.teamManager, `/x?groupId=${team}`)).body.invitations;
      const open = listed.find((entry: { state: string }) => entry.state === "sent");
      expect((await call(revokeInvitation, people.teamManager, `/x?groupId=${company}&id=${open.id}`, { method: "DELETE" })).status).toBe(403);
      expect((await call(revokeInvitation, people.teamManager, `/x?groupId=${team}&id=${open.id}`, { method: "DELETE" })).body).toEqual({ id: open.id, state: "revoked" });
      expect((await call(revokeInvitation, people.teamManager, `/x?groupId=${team}&id=${open.id}`, { method: "DELETE" })).status).toBe(409);
      expect((await call(accept, 0, "/x", { method: "POST", body: { token } }))).toMatchObject({ status: 409, body: { code: "invitation_revoked" } });
    });
  });
});
