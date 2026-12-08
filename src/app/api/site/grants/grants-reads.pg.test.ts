import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

import {
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../../../test/pg/harness";

/*
 * What the grant pages read: duties in the reader's language, the Teams a ladder's Manager picks from, and
 * which holder row is the reader's own.
 */
const LADDER = "@pgtest/grant-reads";
const state = vi.hoisted(() => ({ site: null as unknown, actor: 0, asked: [] as { locale: string; sourceLocale?: string; ctx?: string | null }[] }));
vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({
    "@pgtest/grant-reads": {
      flags: 1,
      manifest: { addonId: "@pgtest/grant-reads", sourceLocale: "en", duties: [{ bit: 0, label: "Admit vendors", description: "May admit a vendor." }] },
    },
  }),
}));
vi.mock("@/lib/addons/capability-snapshot", () => ({
  readAvailablePhisProviderIds: async () => new Set(["@pgtest/grant-reads"]),
}));
vi.mock("@/lib/translations", () => ({
  translateBatchWithCache: async (input: { locale: string; sourceLocale?: string; msgs: string[]; ctx?: string | null }) => {
    state.asked.push(input);
    return input.msgs.map((msg) => `[${input.locale}] ${msg}`);
  },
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
import { GET as ladders } from "./route";
import { GET as holders } from "./holders/route";
import { GET as teams } from "./teams/route";

const configured = process.env.PHIS_PG_TEST === "1";
const read = async (handler: (request: NextRequest) => Promise<Response>, path: string) => {
  const response = await handler(new NextRequest(`https://server.test/api/site/grants${path}`));
  return { status: response.status, body: await response.json() };
};

describe.skipIf(!configured)("the grant pages' reads", () => {
  let site: PhiTestSite;
  const people = { manager: 0, editor: 0, staff: 0 };
  let team = 0;

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("grant-reads");
    state.site = { id: site.id, key: site.key };
    for (const name of Object.keys(people) as (keyof typeof people)[]) {
      people[name] = await createPhiTestUser(site);
      await pool.query(
        `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
        [people[name], site.id, PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole.Staff],
      );
    }
    await writePhiLadderGrant(pool, { siteId: site.id, userId: people.manager, grant: { ladder: LADDER, level: 15, duties: 0 }, grantedByUserId: null });
    await writePhiLadderGrant(pool, { siteId: site.id, userId: people.editor, grant: { ladder: LADDER, level: 7, duties: 1 }, grantedByUserId: null });
    team = await createPhiTestGroup(site, "team-sales", PhiSiteGroupKind.Team);
    const retired = await createPhiTestGroup(site, "team-old", PhiSiteGroupKind.Team);
    await pool.query(`UPDATE phis.site_groups SET retired_at = NOW() WHERE id = $1`, [retired]);
    await createPhiTestGroup(site, "vendor-x", PhiSiteGroupKind.Company);
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE ladder_key = $1`, [LADDER]);
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("translates the duties from the Add-on's source language when asked, and refuses an unknown language", async () => {
    state.actor = people.staff;
    const plain = await read(ladders, "");
    expect(plain.body.ladders[0].duties[0]).toMatchObject({ bit: 0, label: "Admit vendors" });
    state.asked = [];
    const german = await read(ladders, "?locale=de");
    expect(german.body.ladders[0].duties[0]).toMatchObject({ label: "[de] Admit vendors", description: "[de] May admit a vendor." });
    expect(state.asked[0]).toMatchObject({ locale: "de", sourceLocale: "en", ctx: `${LADDER} duty` });
    expect((await read(ladders, "?locale=xx-nonsense")).status).toBe(400);
  });

  it("lists the Teams in service for a ladder's Manager who is no Maintainer, and for nobody without standing", async () => {
    state.actor = people.manager;
    expect((await read(teams, "")).body).toEqual({ teams: [{ id: team, name: "team-sales", kind: 1 }] });
    state.actor = people.staff;
    expect((await read(teams, "")).status).toBe(403);
    expect((await read(teams, "?groupId=abc")).status).toBe(400);
  });

  it("marks the reader's own holder row", async () => {
    state.actor = people.manager;
    const { body } = await read(holders, `?ladder=${encodeURIComponent(LADDER)}`);
    const self = Object.fromEntries(body.holders.map((row: { userId: number; self: boolean }) => [row.userId, row.self]));
    expect(self).toEqual({ [people.manager]: true, [people.editor]: false });
  });
});
