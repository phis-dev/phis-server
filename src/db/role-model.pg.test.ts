import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";

import {
  addPhiTestGroupMember,
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";

/**
 * The 0.12 role model against the database: effective Core roles are a person's own OR their Teams' for
 * every direct SQL reader (the session's assurance, the notice list, user administration), Team rights
 * move every member's authorization revision, and the grant routes keep their rules -- the Admin grants
 * anything but to themselves, a ladder's Manager up to Editor and never Core roles to a Team.
 */

const SHOP = "@pgtest/role-model";

const state = vi.hoisted(() => ({ site: null as unknown, actor: 0 }));
vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({
    "@pgtest/role-model": {
      flags: 1,
      manifest: { addonId: "@pgtest/role-model", sourceLocale: "en", levels: 15, duties: [{ bit: 0, label: "Invoices", description: "Issues invoices." }] },
    },
  }),
}));
vi.mock("@/lib/addons/capability-snapshot", () => ({
  readAvailablePhisProviderIds: async () => new Set(["@pgtest/role-model"]),
}));
vi.mock("@/lib/guards/site-admin-api", async () => {
  const { getEffectiveUserSiteAuthorization } = await import("@/db/user-site-memberships");
  const context = async () => {
    const site = state.site as { id: number };
    return { context: { site, session: { userId: state.actor }, siteRole: await getEffectiveUserSiteAuthorization(state.actor, site.id) }, error: null };
  };
  return { requireSiteAuthenticatedApiContext: context };
});

import { DELETE as deletePersonal, PUT as putPersonal } from "@/app/api/site/grants/personal/route";
import { GET as getTeam, PUT as putTeam } from "@/app/api/site/grants/teams/route";
import { GET as getCandidates } from "@/app/api/site/grants/candidates/route";
import { GET as getHolders } from "@/app/api/site/grants/holders/route";
import { isPhiSiteStaff, loadPhiTeamGrants, readPhiEffectiveCoreRoleFlags, writePhiLadderGrant } from "./ladder-grants.mts";
import { canPhiManageAccounting, PHI_CORE_ACCOUNTING_LADDER } from "@/lib/authorization";
import { getEffectiveUserSiteAuthorization, listPhiSiteUserIdsWithCoreRoles } from "./user-site-memberships";
import { getSessionById } from "./user-sessions";
import { listAdminUsersForSite } from "./user-admin";
import { listPhiCountingLadders } from "@/lib/addons/ladders";

function call(method: string, path: string, body?: unknown) {
  return new NextRequest(`https://server.test/api/site/grants/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("the 0.12 role model", () => {
  let site: PhiTestSite;
  let admin: number;
  let manager: number;
  let accountant: number;
  let staff: number;
  let team: number;

  async function claim(userId: number, flags: number) {
    const pool = await requirePhiTestDatabase();
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, site_id, provider_id) DO UPDATE SET role_flags = EXCLUDED.role_flags`,
      [userId, site.id, PHI_CORE_ROLE_PROVIDER_ID, flags],
    );
  }

  beforeAll(async () => {
    site = await createPhiTestSite("role-model");
    state.site = site;
    admin = await createPhiTestUser(site);
    manager = await createPhiTestUser(site);
    accountant = await createPhiTestUser(site);
    staff = await createPhiTestUser(site);
    await claim(admin, PhiBaseRole.Admin);
    await claim(manager, PhiBaseRole.Staff);
    await claim(accountant, PhiBaseRole.Staff);
    await claim(staff, PhiBaseRole.Staff);
    team = await createPhiTestGroup(site, "accounting-team", 1);
    await addPhiTestGroupMember({ site, groupId: team, userId: accountant, membershipFlags: 1 });
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE ladder_key = $1`, [SHOP]);
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("gives Core roles to a Team through the Admin alone, never Admin, Maintainer or Staff", async () => {
    state.actor = admin;
    const grants = { groupId: team, coreRoleFlags: PhiBaseRole.Accountant, ladders: [] };
    expect((await putTeam(call("PUT", "teams", { ...grants, coreRoleFlags: PhiBaseRole.Maintainer }))).status).toBe(400);
    // Nor Staff: every member of a Team is Staff already.
    const withStaff = await putTeam(call("PUT", "teams", { ...grants, coreRoleFlags: PhiBaseRole.Staff | PhiBaseRole.Accountant }));
    expect(withStaff.status).toBe(400);
    expect(await withStaff.json()).toEqual({
      error: "invalid_team_grants",
      issues: ["team.coreRoleFlags: a Team never carries Admin, Maintainer or Staff"],
    });
    const before = (await getEffectiveUserSiteAuthorization(accountant, site.id)).authorizationRevision;
    const answer = await putTeam(call("PUT", "teams", grants));
    expect(answer.status).toBe(200);
    expect((await answer.json()).team.coreRoleFlags).toBe(PhiBaseRole.Accountant);
    // Every member's revision moves with a Team's rights.
    expect((await getEffectiveUserSiteAuthorization(accountant, site.id)).authorizationRevision).toBeGreaterThan(before);

    state.actor = staff;
    expect((await putTeam(call("PUT", "teams", { ...grants, coreRoleFlags: PhiBaseRole.Supporter }))).status).toBe(403);
    expect((await getTeam(call("GET", `teams?groupId=${team}`))).status).toBe(403);
  });

  it("reads a Team's Core roles wherever Core roles are read: the session's assurance, notices, the user list", async () => {
    const pool = await requirePhiTestDatabase();
    expect(await readPhiEffectiveCoreRoleFlags(pool, site.id, accountant)).toBe(PhiBaseRole.Staff | PhiBaseRole.Accountant);
    expect(await listPhiSiteUserIdsWithCoreRoles(site.id, PhiBaseRole.Accountant)).toEqual([accountant]);
    // The session row carries the effective flags, which is what the factor policy scoped to roles reads.
    const id = "00000000-0000-4000-8000-00000000c012";
    await pool.query(`INSERT INTO phis.site_auth_config (site_id) VALUES ($1) ON CONFLICT DO NOTHING`, [site.id]);
    await pool.query(
      `INSERT INTO phis.user_sessions (id, user_id, site_id, session_secret_hash, expires_at)
       VALUES ($1, $2, $3, decode(repeat('ab', 32), 'hex'), NOW() + INTERVAL '1 day')`,
      [id, accountant, site.id],
    );
    expect((await getSessionById(id))?.coreRoleFlags).toBe(PhiBaseRole.Staff | PhiBaseRole.Accountant);
    const list = await listAdminUsersForSite(site.id, { ladders: listPhiCountingLadders(new Set([SHOP])), search: "", pageSize: 50 });
    const row = list.rows.find((entry) => entry.id === accountant)!;
    expect(row.coreRoleFlags).toBe(PhiBaseRole.Staff);
    expect(row.effectiveCoreRoleFlags).toBe(PhiBaseRole.Staff | PhiBaseRole.Accountant);
    // A retired Team carries nothing from that moment.
    await pool.query(`UPDATE phis.site_groups SET retired_at = NOW() WHERE id = $1`, [team]);
    expect(await readPhiEffectiveCoreRoleFlags(pool, site.id, accountant)).toBe(PhiBaseRole.Staff);
    await pool.query(`UPDATE phis.site_groups SET retired_at = NULL WHERE id = $1`, [team]);
  });

  it("counts no Staff bit a Team still holds from before: a member with no role of their own is no Staff through it", async () => {
    const pool = await requirePhiTestDatabase();
    const member = await createPhiTestUser(site);
    const legacy = await createPhiTestGroup(site, "legacy-staff-team", 1);
    await addPhiTestGroupMember({ site, groupId: legacy, userId: member, membershipFlags: 1 });
    // Written by hand, as a Team saved before the mask left Staff out; the hand SQL of 0.12.1 clears it.
    await pool.query(
      `INSERT INTO phis.site_team_core_roles (group_id, site_id, role_flags) VALUES ($1, $2, $3)`,
      [legacy, site.id, PhiBaseRole.Staff | PhiBaseRole.Supporter],
    );
    expect(await readPhiEffectiveCoreRoleFlags(pool, site.id, member)).toBe(PhiBaseRole.Supporter);
    expect((await loadPhiTeamGrants(pool, site.id, legacy)).coreRoleFlags).toBe(PhiBaseRole.Supporter);
    await pool.query(`UPDATE phis.site_team_core_roles SET role_flags = $2 WHERE group_id = $1`, [legacy, PhiBaseRole.Staff]);
    expect(await readPhiEffectiveCoreRoleFlags(pool, site.id, member)).toBe(0);
    expect(await isPhiSiteStaff(pool, site.id, member)).toBe(false);
    await pool.query(`DELETE FROM phis.site_groups WHERE id = $1`, [legacy]);
  });

  it("lets the Admin make a Manager, and the Manager grant up to Editor, never to themselves", async () => {
    state.actor = admin;
    expect((await putPersonal(call("PUT", "personal", { userId: admin, grant: { ladder: SHOP, level: 1, duties: 0 } }))).status).toBe(403);
    expect((await putPersonal(call("PUT", "personal", { userId: manager, grant: { ladder: SHOP, level: 15, duties: 0 } }))).status).toBe(200);

    state.actor = manager;
    expect((await putPersonal(call("PUT", "personal", { userId: staff, grant: { ladder: SHOP, level: 7, duties: 1 } }))).status).toBe(200);
    expect((await putPersonal(call("PUT", "personal", { userId: staff, grant: { ladder: SHOP, level: 15, duties: 0 } }))).status).toBe(403);
    expect((await putPersonal(call("PUT", "personal", { userId: manager, grant: { ladder: SHOP, level: 7, duties: 0 } }))).status).toBe(403);
    // A duty the Add-on does not declare is the caller's mistake.
    expect((await putPersonal(call("PUT", "personal", { userId: staff, grant: { ladder: SHOP, level: 7, duties: 2 } }))).status).toBe(400);

    const levels = (await getEffectiveUserSiteAuthorization(staff, site.id)).levelClaims;
    expect(levels).toEqual([{ ladder: SHOP, level: 7, duties: 1 }]);
  });

  it("lets a ladder's Manager give a Team up to Editor on that ladder, never Core roles, never to a Team they stand in", async () => {
    state.actor = manager;
    const ladders = [{ ladder: SHOP, maxLevel: 7, duties: [{ duty: 0, minTeamLevel: 7 }] }];
    expect((await putTeam(call("PUT", "teams", { groupId: team, coreRoleFlags: PhiBaseRole.Accountant, ladders }))).status).toBe(200);
    expect((await putTeam(call("PUT", "teams", { groupId: team, coreRoleFlags: PhiBaseRole.Accountant, ladders: [{ ...ladders[0], maxLevel: 15 }] }))).status).toBe(400);
    expect((await putTeam(call("PUT", "teams", { groupId: team, coreRoleFlags: PhiBaseRole.Supporter, ladders }))).status).toBe(403);
    // Team level Member: Member on the ladder, without the duty that asks for Editor in the Team.
    expect((await getEffectiveUserSiteAuthorization(accountant, site.id)).levelClaims).toEqual([{ ladder: SHOP, level: 1, duties: 0 }]);

    await addPhiTestGroupMember({ site, groupId: team, userId: manager, membershipFlags: 1 });
    expect((await putTeam(call("PUT", "teams", { groupId: team, coreRoleFlags: PhiBaseRole.Accountant, ladders: [] }))).status).toBe(403);
  });

  it("grants Core's accounting ladder as any ladder: it counts without an Add-on, offers Member and Manager, its Manager grants Member", async () => {
    const pool = await requirePhiTestDatabase();
    const head = await createPhiTestUser(site);
    const clerk = await createPhiTestUser(site);
    await claim(head, PhiBaseRole.Accountant);
    await claim(clerk, PhiBaseRole.Accountant);
    state.actor = admin;
    expect((await putPersonal(call("PUT", "personal", { userId: head, grant: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: 15, duties: 0 } }))).status).toBe(200);
    // Core's ladder declares no duties.
    expect((await putPersonal(call("PUT", "personal", { userId: clerk, grant: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: 1, duties: 1 } }))).status).toBe(400);
    const headRole = await getEffectiveUserSiteAuthorization(head, site.id);
    expect(headRole.levelClaims).toEqual([{ ladder: PHI_CORE_ACCOUNTING_LADDER, level: 15, duties: 0 }]);
    expect(canPhiManageAccounting({ authenticated: true, ...headRole })).toBe(true);

    state.actor = head;
    // It offers no Editor (nor Author): refused whoever grants.
    const editor = await putPersonal(call("PUT", "personal", { userId: clerk, grant: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: 7, duties: 0 } }));
    expect(editor.status).toBe(409);
    expect(await editor.json()).toEqual({ error: "level_not_offered" });
    expect((await putPersonal(call("PUT", "personal", { userId: clerk, grant: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: 1, duties: 0 } }))).status).toBe(200);
    expect((await putPersonal(call("PUT", "personal", { userId: clerk, grant: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: 15, duties: 0 } }))).status).toBe(403);
    const clerkRole = await getEffectiveUserSiteAuthorization(clerk, site.id);
    expect(clerkRole.levelClaims).toEqual([{ ladder: PHI_CORE_ACCOUNTING_LADDER, level: 1, duties: 0 }]);
    expect(canPhiManageAccounting({ authenticated: true, ...clerkRole })).toBe(false);
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE site_id = $1 AND ladder_key = $2`, [site.id, PHI_CORE_ACCOUNTING_LADDER]);
  });

  it("grants Core's accounting ladder only to an Accountant, their own or a Team's, and a Team entry only to a Team carrying it", async () => {
    const pool = await requirePhiTestDatabase();
    const accounting = encodeURIComponent(PHI_CORE_ACCOUNTING_LADDER);
    const own = await createPhiTestUser(site);
    await claim(own, PhiBaseRole.Staff | PhiBaseRole.Accountant);
    const level = { ladder: PHI_CORE_ACCOUNTING_LADDER, level: 1, duties: 0 };
    state.actor = admin;
    // `staff` holds no Accountant role: refused, with Core's code.
    const refused = await putPersonal(call("PUT", "personal", { userId: staff, grant: level }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "role_required" });
    // An Accountant of their own, and one through the Team `team` (Accountant since the first case).
    expect((await putPersonal(call("PUT", "personal", { userId: own, grant: level }))).status).toBe(200);
    expect((await putPersonal(call("PUT", "personal", { userId: accountant, grant: level }))).status).toBe(200);
    // An Add-on's ladder asks no role.
    expect((await putPersonal(call("PUT", "personal", { userId: staff, grant: { ladder: SHOP, level: 3, duties: 0 } }))).status).toBe(200);

    // Candidates: only who holds the role (own or a Team's); on an Add-on's ladder every Staff account.
    const candidates = async (ladder: string) => ((await (await getCandidates(call("GET", `candidates?ladder=${ladder}&pageSize=50`))).json()) as {
      items: { userId: number }[];
    }).items.map((item) => item.userId);
    const forAccounting = await candidates(accounting);
    expect(forAccounting).toEqual(expect.arrayContaining([own, accountant]));
    expect(forAccounting).not.toContain(staff);
    expect(await candidates(encodeURIComponent(SHOP))).toContain(staff);

    // A grant whose holder lacks the role -- written before the rule, or the role gone since -- stays, marked
    // inactive, and is always taken back.
    await writePhiLadderGrant(pool, { siteId: site.id, userId: staff, grant: level, grantedByUserId: null });
    const holders = ((await (await getHolders(call("GET", `holders?ladder=${accounting}`))).json()) as {
      holders: { userId: number; inactive: boolean; inactiveReason: string | null }[];
    }).holders;
    const inactive = Object.fromEntries(holders.map((row) => [row.userId, row.inactive]));
    expect(inactive).toMatchObject({ [staff]: true, [own]: false, [accountant]: false });
    expect(holders.find((row) => row.userId === staff)).toMatchObject({ inactiveReason: "role" });
    const shopHolders = ((await (await getHolders(call("GET", `holders?ladder=${encodeURIComponent(SHOP)}`))).json()) as {
      holders: { inactive: boolean }[];
    }).holders;
    expect(shopHolders.every((row) => row.inactive === false)).toBe(true);
    expect((await deletePersonal(call("DELETE", "personal", { userId: staff, ladder: PHI_CORE_ACCOUNTING_LADDER }))).status).toBe(200);

    // Teams: an entry needs a Team carrying the role; the role and the entry may come in one change.
    const bare = await createPhiTestGroup(site, "bare-team", 1);
    const entry = [{ ladder: PHI_CORE_ACCOUNTING_LADDER, maxLevel: 1, duties: [] }];
    const teamRefused = await putTeam(call("PUT", "teams", { groupId: bare, coreRoleFlags: PhiBaseRole.Supporter, ladders: entry }));
    expect(teamRefused.status).toBe(409);
    expect(await teamRefused.json()).toEqual({ error: "role_required", ladder: PHI_CORE_ACCOUNTING_LADDER });
    const teamsFor = async (query: string) => ((await (await getTeam(call("GET", `teams${query}`))).json()) as {
      teams: { id: number }[];
    }).teams.map((row) => row.id);
    expect(await teamsFor(`?ladder=${accounting}`)).toEqual([team]);
    expect(await teamsFor("")).toEqual(expect.arrayContaining([team, bare]));
    expect((await putTeam(call("PUT", "teams", { groupId: bare, coreRoleFlags: PhiBaseRole.Accountant, ladders: entry }))).status).toBe(200);
    expect(await teamsFor(`?ladder=${accounting}`)).toEqual(expect.arrayContaining([team, bare]));
    // Taking the role away keeps the entry, which then counts for nothing; taking the entry back is allowed.
    expect((await putTeam(call("PUT", "teams", { groupId: bare, coreRoleFlags: 0, ladders: entry }))).status).toBe(200);
    expect((await putTeam(call("PUT", "teams", { groupId: bare, coreRoleFlags: 0, ladders: [] }))).status).toBe(200);
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE site_id = $1 AND ladder_key = $2`, [site.id, PHI_CORE_ACCOUNTING_LADDER]);
  });

  it("lists each user's effective levels and filters a ladder on them: offered levels, Staff, a Core ladder's role", async () => {
    const pool = await requirePhiTestDatabase();
    const holder = await createPhiTestUser(site);
    const customer = await createPhiTestUser(site);
    const noRole = await createPhiTestUser(site);
    await claim(holder, PhiBaseRole.Staff | PhiBaseRole.Accountant);
    await claim(noRole, PhiBaseRole.Staff);
    // Written as a grant made before the rules: an Editor, a customer's level, an accounting level without the role.
    const write = (userId: number, ladder: string, level: number) =>
      writePhiLadderGrant(pool, { siteId: site.id, userId, grant: { ladder: ladder as typeof SHOP, level: level as 1, duties: 0 }, grantedByUserId: null });
    await write(holder, SHOP, 7);
    await write(holder, PHI_CORE_ACCOUNTING_LADDER, 15);
    await write(customer, SHOP, 15);
    await write(noRole, PHI_CORE_ACCOUNTING_LADDER, 15);
    const counting = listPhiCountingLadders(new Set([SHOP]));
    // The same ladder offering Member and Manager only: a stored Editor counts as Member.
    const narrowed = new Map(counting);
    narrowed.set(SHOP, { ...counting.get(SHOP)!, levels: 1 | 8 });
    const rows = async (ladders: typeof counting, ladder?: { ladder: string; minLevel?: number; duties?: number }) =>
      (await listAdminUsersForSite(site.id, { ladders, ladder, pageSize: 200 })).rows;
    const levelsOf = (list: Awaited<ReturnType<typeof rows>>, userId: number) => list.find((row) => row.id === userId)?.levels;

    const all = await rows(counting);
    // Core's ladders first, then the Add-ons'.
    expect(levelsOf(all, holder)).toEqual([{ ladder: PHI_CORE_ACCOUNTING_LADDER, level: 15 }, { ladder: SHOP, level: 7 }]);
    expect(levelsOf(all, customer)).toEqual([]);
    expect(levelsOf(all, noRole)).toEqual([]);
    expect(levelsOf(await rows(narrowed), holder)).toEqual([{ ladder: PHI_CORE_ACCOUNTING_LADDER, level: 15 }, { ladder: SHOP, level: 1 }]);

    const ids = (list: Awaited<ReturnType<typeof rows>>) => list.map((row) => row.id);
    expect(ids(await rows(counting, { ladder: SHOP, minLevel: 7 }))).toEqual(expect.arrayContaining([holder, admin]));
    expect(ids(await rows(counting, { ladder: SHOP }))).not.toContain(customer);
    expect(ids(await rows(narrowed, { ladder: SHOP, minLevel: 7 }))).not.toContain(holder);
    expect(ids(await rows(narrowed, { ladder: SHOP, minLevel: 3 }))).not.toContain(holder);
    expect(ids(await rows(narrowed, { ladder: SHOP, minLevel: 1 }))).toContain(holder);
    expect(ids(await rows(counting, { ladder: PHI_CORE_ACCOUNTING_LADDER, minLevel: 15 }))).toEqual(expect.arrayContaining([holder, admin]));
    expect(ids(await rows(counting, { ladder: PHI_CORE_ACCOUNTING_LADDER, minLevel: 15 }))).not.toContain(noRole);
    // A ladder that does not count here: the Admins alone.
    expect(ids(await rows(counting, { ladder: "@pgtest/gone", minLevel: 1 }))).toEqual([admin]);

    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE site_id = $1 AND user_id = ANY($2::int[])`, [site.id, [holder, customer, noRole]]);
  });

  it("refuses grants on a group that is not a Team", async () => {
    state.actor = admin;
    const project = await createPhiTestGroup(site, "a-project", 3);
    expect((await putTeam(call("PUT", "teams", { groupId: project, coreRoleFlags: PhiBaseRole.Supporter, ladders: [] }))).status).toBe(409);
  });
});
