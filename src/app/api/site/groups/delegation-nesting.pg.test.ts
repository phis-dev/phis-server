import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../test/pg/harness";

/*
 * Delegated member administration and nested groups through the real guards and routes (owner,
 * 2026-12-13): an Add-on's declared groups, and its runtime groups where the manifest says
 * `groupWriter.members: "site"`, are filled in the Site's group administration -- by Maintainer and Admin
 * and by whoever meets `groupWriter.requires`; everything else of an Add-on stays a 409. Nesting grants
 * reach, never acquaintance. Only the session read, the Site lookup, the CSRF check, the installed
 * manifests and the Site's available providers are stood in for.
 */
const SHOP = "@pgtest/shopdelegate";
const KEEPER = "@pgtest/keeper";

const state = vi.hoisted(() => ({
  site: null as null | { id: number; key: string; name: string; defaultLocale: string; sourceLocale: string; timeZone: string },
  available: new Set<string>(),
  manifests: {} as Record<string, { manifest: unknown; flags: number }>,
}));

vi.mock("@/lib/api-v1-guard", () => ({ guardPhiTransportKey: async () => null, guardPhiTransportRequest: async () => null, guardApiV1: async () => null, readApiV1TokenMode: async () => null }));
vi.mock("@/lib/site-context", () => ({ resolveSiteFromHeaders: async () => state.site }));
vi.mock("@/lib/site-auth/authenticated-site-user", () => ({
  requireCsrfCheckedSite: async () => ({ ok: true, site: state.site }),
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

import { PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import { buildPhisAddonCapabilities } from "@/lib/addons/capabilities";
import type { PhisAddonManifestV1 } from "@/lib/addons/contract";
import { writePhiLadderGrant } from "@/db/ladder-grants.mts";
import { createPhisAddonSiteGroup, ensurePhisAddonSiteGroups } from "@/db/server-addon-groups.mts";
import { GET as groups, PUT as putMember, DELETE as deleteMember } from "./route";
import { GET as candidates } from "./candidates/route";
import { GET as nesting, PUT as putNesting, DELETE as deleteNesting } from "./nesting/route";
import { PUT as putMemberV1 } from "../../v1/groups/[groupId]/members/[userId]/route";

const configured = process.env.PHIS_PG_TEST === "1";
const { Member, Author, Editor, Manager } = { Member: 1, Author: 3, Editor: 7, Manager: 15 };

function manifestOf(addonId: string, extra: Record<string, unknown>): PhisAddonManifestV1 {
  return {
    manifestVersion: 1, name: "Test Add-on", addonId, packageName: addonId, levels: 15, sourceLocale: "en",
    levelDescriptions: { member: "Read.", author: "Add.", editor: "Change.", manager: "Manage." },
    packageVersion: "0.1.0", serverAbi: "1", capabilities: [], serviceProviders: [],
    requiredCoreCapabilities: ["@phis/server/groups:v1"], apiRoutes: [], hooks: [], jobs: [], settings: [],
    schema: null, queries: null, migrationVersion: 1,
    ...extra,
  } as unknown as PhisAddonManifestV1;
}

const SHOP_MANIFEST = manifestOf(SHOP, {
  groups: [{ key: "customers", name: "Customers", kind: PhiSiteGroupKind.Company, nest: { maxLevel: "member" } }],
  groupWriter: { requires: [{ ladder: SHOP, minLevel: "manager" }], members: "site" },
});
const KEEPER_MANIFEST = manifestOf(KEEPER, {
  groupWriter: { requires: [{ ladder: KEEPER, minLevel: "manager" }] },
});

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

describe.skipIf(!configured)("delegated member administration and nested groups through the routes", () => {
  let pool: Pool;
  let site: PhiTestSite;
  const people = {
    admin: 0, maintainer: 0, shopManager: 0, staff: 0, customerA: 0, customerB: 0, firmManager: 0, outsider: 0,
  };
  let customers = 0;
  let firmA = 0;
  let firmB = 0;
  let keeperFirm = 0;
  let coreProject = 0;
  let coreTeam = 0;

  async function role(userId: number, flags: number) {
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, site_id, provider_id) DO UPDATE SET role_flags = EXCLUDED.role_flags`,
      [userId, site.id, PHI_CORE_ROLE_PROVIDER_ID, flags],
    );
  }
  async function memberRows(groupId: number, userId: number) {
    const { rows } = await pool.query<{ source_provider_id: string; source_connection_key: string; membership_flags: number }>(
      `SELECT source_provider_id, source_connection_key, membership_flags FROM phis.site_group_members
       WHERE group_id = $1 AND user_id = $2 ORDER BY source_connection_key`,
      [groupId, userId],
    );
    return rows;
  }
  const shopGroups = (actorUserId: number) => buildPhisAddonCapabilities({
    manifest: SHOP_MANIFEST, manifestDigest: "pgtest", siteId: site.id, siteKey: site.key, actorUserId,
  }).groups!;
  const put = (actor: number, groupId: number, userId: number, membershipFlags = Member) =>
    call(putMember, actor, `/x?groupId=${groupId}&userId=${userId}`, { method: "PUT", body: { membershipFlags } });

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("delegation");
    state.site = { id: site.id, key: site.key, name: site.key, defaultLocale: "en", sourceLocale: "en", timeZone: "UTC" };
    state.available = new Set([SHOP, KEEPER]);
    state.manifests = { [SHOP]: { manifest: SHOP_MANIFEST, flags: 1 }, [KEEPER]: { manifest: KEEPER_MANIFEST, flags: 1 } };
    for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createPhiTestUser(site);
    await role(people.admin, PhiBaseRole.Admin);
    await role(people.maintainer, PhiBaseRole.Maintainer);
    await role(people.shopManager, PhiBaseRole.Staff);
    await role(people.staff, PhiBaseRole.Staff);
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
    customers = (await ensurePhisAddonSiteGroups(pool, {
      providers: () => [],
      addonId: SHOP, siteId: site.id, declared: [{ key: "customers", name: "Customers", kind: PhiSiteGroupKind.Company }],
    }))[0]!.groupId;
    firmA = (await createPhisAddonSiteGroup(pool, { addonId: SHOP, siteId: site.id, key: "firm-a", name: "Firm A", kind: 2, providers: () => [] })).groupId;
    firmB = (await createPhisAddonSiteGroup(pool, { addonId: SHOP, siteId: site.id, key: "firm-b", name: "Firm B", kind: 2, providers: () => [] })).groupId;
    keeperFirm = (await createPhisAddonSiteGroup(pool, { addonId: KEEPER, siteId: site.id, key: "kept", name: "Kept", kind: 2, providers: () => [] })).groupId;
    coreProject = await createPhiTestGroup(site, "core-project", PhiSiteGroupKind.Project);
    coreTeam = await createPhiTestGroup(site, "core-team", PhiSiteGroupKind.Team);
    await addPhiTestGroupMember({ site, groupId: coreProject, userId: people.firmManager, membershipFlags: Manager });
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM phis.site_groups WHERE provider_id = ANY($1::varchar[])`, [[SHOP, KEEPER]]);
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE ladder_key = $1`, [SHOP]);
    await dropPhiTestSites();
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = ANY($1::varchar[])`, [[SHOP, KEEPER]]);
    await closePhiTestPool();
  });

  describe("delegated member administration", () => {
    it("accepts a declared group's members from Maintainer and Admin, written under the Add-on's provider", async () => {
      expect((await put(people.maintainer, customers, people.outsider)).status).toBe(200);
      expect(await memberRows(customers, people.outsider)).toEqual([
        { source_provider_id: SHOP, source_connection_key: "local", membership_flags: Member },
      ]);
      expect((await call(deleteMember, people.admin, `/x?groupId=${customers}&userId=${people.outsider}`, { method: "DELETE" })).status).toBe(200);
      expect(await memberRows(customers, people.outsider)).toEqual([]);
    });

    it("accepts a members:\"site\" runtime group's members from Admin and from whoever meets groupWriter.requires", async () => {
      expect((await put(people.admin, firmA, people.customerA)).status).toBe(200);
      // A delegate adds nobody directly (they invite); Maintainer and Admin do.
      expect((await put(people.shopManager, firmA, people.firmManager, Manager)).body.error).toBe("invite_only");
      expect((await put(people.admin, firmA, people.firmManager)).status).toBe(200);
      expect((await put(people.shopManager, firmA, people.firmManager, Manager)).status).toBe(200);
      expect((await put(people.admin, firmB, people.customerB)).status).toBe(200);
      expect((await put(people.admin, firmB, people.outsider)).status).toBe(200);
      // The same on the provider-neutral route.
      expect((await call(putMemberV1, people.shopManager, "/x", {
        method: "PUT", body: { membershipFlags: Author }, params: { groupId: String(firmB), userId: String(people.outsider) },
      })).status).toBe(200);
      expect((await call(deleteMember, people.shopManager, `/x?groupId=${firmB}&userId=${people.outsider}`, { method: "DELETE" })).status).toBe(200);
      // Somebody who meets nothing of it is refused as before.
      expect((await put(people.staff, firmA, people.outsider)).status).toBe(403);
    });

    it("lets the group's own Manager change and remove below Manager, and add nobody", async () => {
      // The same refusal for a customer's id, a colleague's id and an id nobody has, on both routes.
      for (const userId of [people.outsider, people.staff, 2_000_000_000]) {
        const refused = await put(people.firmManager, firmA, userId);
        expect(refused).toMatchObject({ status: 403, body: { error: "invite_only" } });
        expect((await call(putMemberV1, people.firmManager, "/x", {
          method: "PUT", body: { membershipFlags: Member }, params: { groupId: String(firmA), userId: String(userId) },
        })).body).toEqual(refused.body);
      }
      expect((await put(people.admin, firmA, people.outsider)).status).toBe(200);
      expect((await put(people.firmManager, firmA, people.outsider, Author)).status).toBe(200);
      expect((await put(people.firmManager, firmA, people.outsider, Manager)).body.error).toBe("manager_level_forbidden");
      expect((await call(deleteMember, people.firmManager, `/x?groupId=${firmA}&userId=${people.outsider}`, { method: "DELETE" })).status).toBe(200);
    });

    it("keeps refusing a group its Add-on fills itself, and any group of an Add-on that is not available", async () => {
      const refused = await put(people.admin, keeperFirm, people.outsider);
      expect(refused).toMatchObject({ status: 409, body: { error: "membership_refused" } });
      expect(refused.body.message).toContain(KEEPER);
      state.available = new Set([KEEPER]);
      try {
        expect(await put(people.admin, firmA, people.outsider)).toMatchObject({ status: 409, body: { error: "membership_refused" } });
      } finally {
        state.available = new Set([SHOP, KEEPER]);
      }
    });

    it("reports abilities and editable rows as the routes decide them", async () => {
      const delegated = await call(groups, people.shopManager, `/x?groupId=${firmA}`);
      expect(delegated.body.group.can).toMatchObject({ members: true, rename: false, retire: false, flags: false, nest: false });
      expect(delegated.body.members.every((member: { editable: boolean }) => member.editable)).toBe(true);
      const kept = await call(groups, people.maintainer, `/x?groupId=${keeperFirm}`);
      expect(kept.body.group.can.members).toBe(false);
      // The Site list says the same per row.
      const list = await call(groups, people.maintainer, "/x?scope=site");
      const row = (id: number) => list.body.rows.find((entry: { id: number }) => entry.id === id);
      expect(row(firmA).manages).toBe(true);
      expect(row(keeperFirm).manages).toBe(false);
    });

    it("takes addMember and removeMember from an Add-on that hands its members to the Site", async () => {
      await expect(shopGroups(people.shopManager).addMember({ groupId: firmA, userId: people.outsider, level: "member" }))
        .rejects.toThrow(/groupWriter\.members "site"/u);
      await expect(shopGroups(people.shopManager).removeMember({ groupId: firmA, userId: people.customerA }))
        .rejects.toThrow(/groupWriter\.members "site"/u);
      // It keeps making groups.
      expect((await shopGroups(people.shopManager).create({ key: "firm-c", name: "Firm C", kind: 2 })).id).toBeGreaterThan(0);
    });
  });

  describe("nesting through groups:v1", () => {
    it("nests the Add-on's own groups into a declared group that states nest, up to its maxLevel", async () => {
      const shop = shopGroups(people.shopManager);
      await expect(shop.nest({ groupId: customers, memberGroupId: firmA, level: "author" })).rejects.toThrow(/at most at member/u);
      expect(await shop.nest({ groupId: customers, memberGroupId: firmA, level: "member" })).toBe(true);
      expect(await shop.nest({ groupId: customers, memberGroupId: firmB, level: "member" })).toBe(true);
      await expect(shop.nest({ groupId: customers, memberGroupId: keeperFirm, level: "member" })).rejects.toThrow(/own and in service/u);
      await expect(shop.nest({ groupId: firmA, memberGroupId: customers, level: "member" })).rejects.toThrow(/nesting_cycle/u);
      expect(await shop.nesting()).toEqual(expect.arrayContaining([
        { groupId: customers, memberGroupId: firmA, level: "member" },
        { groupId: customers, memberGroupId: firmB, level: "member" },
      ]));
      // Everybody in the firms reaches `customers`, as rows Core wrote.
      expect(await memberRows(customers, people.customerA)).toEqual([
        { source_provider_id: SHOP, source_connection_key: "nested", membership_flags: Member },
      ]);
      // The Add-on refuses nobody else's writer: a person meeting nothing cannot nest.
      await expect(shopGroups(people.staff).nest({ groupId: customers, memberGroupId: firmA, level: "member" }))
        .rejects.toThrow(/does not meet the policy/u);
    });

    it("never makes a derived member anybody's colleague: rosters, members(), user(), scope=mine", async () => {
      // The roster of `customers` to somebody in it only through their firm: nobody.
      const roster = await call(groups, people.customerA, `/x?groupId=${customers}`);
      expect(roster.status).toBe(200);
      expect(roster.body.members).toEqual([]);
      // Their own firm: its direct members only.
      const firm = await call(groups, people.customerA, `/x?groupId=${firmA}`);
      expect(firm.body.members.map((member: { userId: number }) => member.userId).sort())
        .toEqual([people.customerA, people.firmManager].sort());
      // groups:v1, bound to the actor.
      const asCustomer = shopGroups(people.customerA);
      expect(await asCustomer.members(customers)).toEqual([]);
      expect(await asCustomer.user(people.customerB)).toBeNull();
      expect((await asCustomer.myGroups()).map((group) => group.id)).toEqual(expect.arrayContaining([customers, firmA]));
      // "Mine" is the groups one is in directly.
      const mine = await call(groups, people.customerA, "/x?scope=mine");
      expect(mine.body.rows.map((row: { id: number }) => row.id)).toEqual([firmA]);
      // A firm's Manager searches nobody.
      expect(await call(candidates, people.firmManager, `/x?groupId=${firmA}&q=`))
        .toMatchObject({ status: 403, body: { error: "invite_only" } });
      // Administration sees everybody, the derived rows with where they came from.
      const administered = await call(groups, people.maintainer, `/x?groupId=${customers}`);
      expect(administered.body.members).toEqual(expect.arrayContaining([
        expect.objectContaining({ userId: people.customerA, sourceConnectionKey: "nested", via: { groupId: firmA, name: "Firm A" }, editable: false }),
      ]));
      // And counts people, not rows: both firms' customers and the firm's Manager.
      const list = await call(groups, people.maintainer, "/x?scope=site");
      expect(list.body.rows.find((row: { id: number }) => row.id === customers).memberCount).toBe(3);
    });
  });

  describe("nesting through the Site's administration", () => {
    it("lets Maintainer and Admin nest any group in service into a Core group that is no Team", async () => {
      const written = await call(putNesting, people.maintainer, "/x", { method: "PUT", body: { groupId: coreProject, memberGroupId: firmA, level: Author } });
      expect(written.status).toBe(200);
      expect(written.body.edge).toMatchObject({ groupId: coreProject, memberGroupId: firmA, membershipFlags: Author, providerId: "@phis/server/core" });
      expect(await memberRows(coreProject, people.customerA)).toEqual([
        { source_provider_id: SHOP, source_connection_key: "nested", membership_flags: Author },
      ]);
      const listed = await call(nesting, people.admin, `/x?groupId=${coreProject}`);
      expect(listed.body.memberGroups).toEqual([expect.objectContaining({
        groupId: coreProject, memberGroupId: firmA, name: "Firm A", providerId: SHOP, kind: 2, level: Author, editable: true,
      })]);
      const fromBelow = await call(nesting, people.admin, `/x?groupId=${firmA}`);
      expect(fromBelow.body.memberOf.map((edge: { groupId: number; editable: boolean }) => [edge.groupId, edge.editable]))
        .toEqual(expect.arrayContaining([[coreProject, false], [customers, false]]));
      // The Add-on's edge is listed and not editable here.
      const shopEdges = await call(nesting, people.admin, `/x?groupId=${customers}`);
      expect(shopEdges.body.memberGroups.every((edge: { editable: boolean }) => !edge.editable)).toBe(true);
    });

    it("refuses the Manager level, a Team, an Add-on's group as the target, and anybody below Maintainer", async () => {
      expect((await call(putNesting, people.admin, "/x", { method: "PUT", body: { groupId: coreProject, memberGroupId: firmB, level: Manager } })).status).toBe(400);
      expect((await call(putNesting, people.admin, "/x", { method: "PUT", body: { groupId: coreTeam, memberGroupId: firmB, level: Member } })).body.error).toBe("nesting_refused");
      expect((await call(putNesting, people.admin, "/x", { method: "PUT", body: { groupId: customers, memberGroupId: coreProject, level: Member } })).body.error).toBe("nesting_refused");
      expect((await call(putNesting, people.firmManager, "/x", { method: "PUT", body: { groupId: coreProject, memberGroupId: firmB, level: Member } })).status).toBe(403);
      expect((await call(putNesting, people.admin, "/x", { method: "PUT", body: { groupId: firmA, memberGroupId: coreProject, level: Member } })).body.error).toBe("nesting_refused");
      // Only Core's edges go here; the Add-on's stays.
      expect((await call(deleteNesting, people.admin, `/x?groupId=${customers}&memberGroupId=${firmA}`, { method: "DELETE" })).body).toEqual({ removed: false });
      expect((await call(deleteNesting, people.admin, `/x?groupId=${coreProject}&memberGroupId=${firmA}`, { method: "DELETE" })).body).toEqual({ removed: true });
      expect(await memberRows(coreProject, people.customerA)).toEqual([]);
      void Editor;
    });
  });
});
