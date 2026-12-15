import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../../../../test/pg/harness";

/*
 * The Add-on settings route over a real database: who may configure, what is stored, and the readiness it recomputes.
 */
const LADDER = "@pgtest/settings-shop";
const OTHER = "@pgtest/settings-other";
const state = vi.hoisted(() => ({ site: null as unknown, actor: 0 }));
const manifest = (name: string, levels: number | undefined, settings: unknown[]) => ({
  flags: 1,
  manifest: { addonId: name, name, packageName: name, ...(levels ? { levels } : {}), settings },
});
vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({
    "@pgtest/settings-shop": manifest("@pgtest/settings-shop", 1 | 4 | 8, [
      { name: "seller", type: "text", description: "Who sells.", required: true },
      { name: "days", type: "integer", default: 7 },
      { name: "flag", type: "boolean", default: false },
      { name: "bic", type: "text" },
    ]),
    "@pgtest/settings-other": manifest("@pgtest/settings-other", 1 | 4 | 8, []),
    "@pgtest/settings-plain": manifest("@pgtest/settings-plain", undefined, [{ name: "x", type: "text", default: "" }]),
  }),
}));
vi.mock("@/lib/addons/capability-snapshot", () => ({
  readAvailablePhisProviderIds: async () => new Set(["@pgtest/settings-shop", "@pgtest/settings-other", "@pgtest/settings-plain"]),
}));
vi.mock("@/lib/guards/site-admin-api", async () => {
  const { getEffectiveUserSiteAuthorization } = await import("@/db/user-site-memberships");
  const context = async () => {
    const site = state.site as { id: number };
    return { context: { site, session: { userId: state.actor }, siteRole: await getEffectiveUserSiteAuthorization(state.actor, site.id) }, error: null };
  };
  return { requireSiteAuthenticatedApiContext: context };
});

import { writePhiLadderGrant } from "@/db/ladder-grants.mts";
import { setPhisAddonSiteEnabled } from "@/db/server-addon-sites.mts";
import { GET, PUT } from "./route";

const configured = process.env.PHIS_PG_TEST === "1";
const params = (id: string) => { const [scope, name] = id.split("/"); return { params: Promise.resolve({ scope, name }) }; };
const url = (id: string) => `https://server.test/api/site/addons/${id}/settings`;
const get = async (id: string) => {
  const response = await GET(new NextRequest(url(id)), params(id));
  return { status: response.status, body: await response.json() };
};
const put = async (id: string, body: unknown) => {
  const response = await PUT(new NextRequest(url(id), { method: "PUT", body: JSON.stringify(body) }), params(id));
  return { status: response.status, body: await response.json() };
};

describe.skipIf(!configured)("the Add-on settings route", () => {
  let site: PhiTestSite;
  const people = { admin: 0, manager: 0, otherManager: 0, editor: 0, customer: 0 };

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("addon-settings");
    state.site = { id: site.id, key: site.key };
    for (const name of Object.keys(people) as (keyof typeof people)[]) {
      people[name] = await createPhiTestUser(site);
      if (name === "customer") continue;
      await pool.query(
        `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
        [people[name], site.id, PHI_CORE_ROLE_PROVIDER_ID, name === "admin" ? PhiBaseRole.Admin : PhiBaseRole.Staff],
      );
    }
    await writePhiLadderGrant(pool, { siteId: site.id, userId: people.manager, grant: { ladder: LADDER, level: 15, duties: 0 }, grantedByUserId: null });
    await writePhiLadderGrant(pool, { siteId: site.id, userId: people.otherManager, grant: { ladder: OTHER, level: 15, duties: 0 }, grantedByUserId: null });
    await writePhiLadderGrant(pool, { siteId: site.id, userId: people.editor, grant: { ladder: LADDER, level: 7, duties: 0 }, grantedByUserId: null });
    for (const addonId of [LADDER, "@pgtest/settings-plain"]) {
      await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
        VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addonId]);
      await setPhisAddonSiteEnabled(pool, { siteId: site.id, addonId, enabled: true, configurationStatus: "missing" });
    }
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE ladder_key = ANY($1)`, [[LADDER, OTHER]]);
    await dropPhiTestSites();
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = ANY($1)`, [[LADDER, "@pgtest/settings-plain"]]);
    await closePhiTestPool();
  });

  const status = async () => {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query(`SELECT configuration_status FROM phis.site_server_addons WHERE site_id = $1 AND addon_id = $2`, [site.id, LADDER]);
    return rows[0].configuration_status;
  };

  it("lets the Admin and the Add-on's own Manager read and write, and nobody else", async () => {
    state.actor = people.admin;
    expect((await get(LADDER)).status).toBe(200);
    state.actor = people.manager;
    expect((await get(LADDER)).status).toBe(200);
    for (const actor of [people.editor, people.otherManager, people.customer]) {
      state.actor = actor;
      expect((await get(LADDER)).status).toBe(403);
      expect((await put(LADDER, { seller: "x" })).status).toBe(403);
    }
    // An Add-on without a ladder is the Admin's alone.
    state.actor = people.manager;
    expect((await get("@pgtest/settings-plain")).status).toBe(403);
    state.actor = people.admin;
    expect((await get("@pgtest/settings-plain")).status).toBe(200);
    expect((await get("@pgtest/settings-gone")).status).toBe(404);
  });

  it("answers the declared settings with value and required", async () => {
    state.actor = people.manager;
    expect((await get(LADDER)).body.settings).toEqual([
      { name: "seller", type: "text", description: "Who sells.", default: null, value: null, required: true },
      { name: "days", type: "integer", description: null, default: 7, value: 7, required: false },
      { name: "flag", type: "boolean", description: null, default: false, value: false, required: false },
      { name: "bic", type: "text", description: null, default: null, value: null, required: false },
    ]);
  });

  it("refuses an unknown name and a value of the wrong type without writing anything", async () => {
    state.actor = people.manager;
    expect((await put(LADDER, { nope: "x" })).status).toBe(400);
    expect((await put(LADDER, { seller: "Acme", days: "3" })).status).toBe(400);
    expect((await put(LADDER, { days: 1.5 })).status).toBe(400);
    expect((await put(LADDER, { flag: "true" })).status).toBe(400);
    expect((await put(LADDER, [])).status).toBe(400);
    expect((await get(LADDER)).body.settings[0].value).toBeNull();
    expect(await status()).toBe("missing");
  });

  it("saves partially, recomputes readiness, and resets to the default with null", async () => {
    state.actor = people.manager;
    const saved = await put(LADDER, { seller: "Acme", days: 3 });
    expect(saved.status).toBe(200);
    expect(saved.body.settings.map((entry: { value: unknown }) => entry.value)).toEqual(["Acme", 3, false, null]);
    // `bic` has no value and no default, and is optional: only the required `seller` decides.
    expect(await status()).toBe("ready");
    const reset = await put(LADDER, { days: null, seller: null });
    expect(reset.body.settings.map((entry: { value: unknown }) => entry.value)).toEqual([null, 7, false, null]);
    expect(await status()).toBe("missing");
  });

});
