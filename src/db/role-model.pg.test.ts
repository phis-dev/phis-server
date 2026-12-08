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
      manifest: { addonId: "@pgtest/role-model", sourceLocale: "en", duties: [{ bit: 0, label: "Invoices", description: "Issues invoices." }] },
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

import { PUT as putPersonal } from "@/app/api/site/grants/personal/route";
import { GET as getTeam, PUT as putTeam } from "@/app/api/site/grants/teams/route";
import { readPhiEffectiveCoreRoleFlags } from "./ladder-grants.mts";
import { getEffectiveUserSiteAuthorization, listPhiSiteUserIdsWithCoreRoles } from "./user-site-memberships";
import { getSessionById } from "./user-sessions";
import { listAdminUsersForSite } from "./user-admin";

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

  it("gives Core roles to a Team through the Admin alone, never Admin or Maintainer", async () => {
    state.actor = admin;
    const grants = { groupId: team, coreRoleFlags: PhiBaseRole.Accountant, ladders: [] };
    expect((await putTeam(call("PUT", "teams", { ...grants, coreRoleFlags: PhiBaseRole.Maintainer }))).status).toBe(400);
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
    const list = await listAdminUsersForSite(site.id, { search: "", pageSize: 50 });
    const row = list.rows.find((entry) => entry.id === accountant)!;
    expect(row.coreRoleFlags).toBe(PhiBaseRole.Staff);
    expect(row.effectiveCoreRoleFlags).toBe(PhiBaseRole.Staff | PhiBaseRole.Accountant);
    // A retired Team carries nothing from that moment.
    await pool.query(`UPDATE phis.site_groups SET retired_at = NOW() WHERE id = $1`, [team]);
    expect(await readPhiEffectiveCoreRoleFlags(pool, site.id, accountant)).toBe(PhiBaseRole.Staff);
    await pool.query(`UPDATE phis.site_groups SET retired_at = NULL WHERE id = $1`, [team]);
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

  it("refuses grants on a group that is not a Team", async () => {
    state.actor = admin;
    const project = await createPhiTestGroup(site, "a-project", 3);
    expect((await putTeam(call("PUT", "teams", { groupId: project, coreRoleFlags: PhiBaseRole.Supporter, ladders: [] }))).status).toBe(409);
  });
});
