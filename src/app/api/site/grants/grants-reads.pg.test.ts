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
      // Member, Editor and Manager: no Author.
      manifest: { addonId: "@pgtest/grant-reads", name: "Grant reads", packageName: "@pgtest/grant-reads", sourceLocale: "en", levels: 1 | 4 | 8, levelDescriptions: { member: "Reads vendors.", editor: "Edits vendors.", manager: "Runs vendors." }, duties: [{ bit: 0, label: "Admit vendors", description: "May admit a vendor." }] },
    },
    // No levels: no ladder.
    "@pgtest/grant-plain": { flags: 1, manifest: { addonId: "@pgtest/grant-plain", packageName: "@pgtest/grant-plain" } },
  }),
}));
vi.mock("@/lib/addons/capability-snapshot", () => ({
  readAvailablePhisProviderIds: async () => new Set(["@pgtest/grant-reads", "@pgtest/grant-plain"]),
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

import { writePhiLadderGrant, writePhiTeamGrants } from "@/db/ladder-grants.mts";
import { getEffectiveUserSiteAuthorization } from "@/db/user-site-memberships";
import { PHI_CORE_ACCOUNTING_LADDER, PHI_CORE_LADDER_LEVEL_DESCRIPTIONS } from "@/lib/authorization";
import { GET as ladders } from "./route";
import { GET as holders } from "./holders/route";
import { GET as standing } from "./standing/route";
import { GET as teams, PUT as putTeam } from "./teams/route";
import { DELETE as revoke, PUT as grant } from "./personal/route";

const configured = process.env.PHIS_PG_TEST === "1";
const read = async (handler: (request: NextRequest) => Promise<Response>, path: string) => {
  const response = await handler(new NextRequest(`https://server.test/api/site/grants${path}`));
  return { status: response.status, body: await response.json() };
};
const write = async (handler: (request: NextRequest) => Promise<Response>, method: string, body: unknown) => {
  const response = await handler(new NextRequest("https://server.test/api/site/grants", { method, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};

describe.skipIf(!configured)("the grant pages' reads", () => {
  let site: PhiTestSite;
  const people = { manager: 0, editor: 0, staff: 0, author: 0, admin: 0 };
  let customer = 0;
  let team = 0;

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("grant-reads");
    state.site = { id: site.id, key: site.key };
    for (const name of Object.keys(people) as (keyof typeof people)[]) {
      people[name] = await createPhiTestUser(site);
      await pool.query(
        `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
        [people[name], site.id, PHI_CORE_ROLE_PROVIDER_ID, name === "admin" ? PhiBaseRole.Admin : PhiBaseRole.Staff],
      );
    }
    // A member without any Core role: a customer, who holds no level.
    customer = await createPhiTestUser(site);
    // Grants written before the ladder stopped offering Author, and before the customer lost their Staff role.
    await writePhiLadderGrant(pool, { siteId: site.id, userId: people.author, grant: { ladder: LADDER, level: 3, duties: 0 }, grantedByUserId: null });
    await writePhiLadderGrant(pool, { siteId: site.id, userId: customer, grant: { ladder: LADDER, level: 7, duties: 0 }, grantedByUserId: null });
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
    const addonLadder = (body: { ladders: { ladder: string; duties: unknown[] }[] }) => body.ladders.find((entry) => entry.ladder === LADDER)!;
    expect(addonLadder(plain.body).duties[0]).toMatchObject({ bit: 0, label: "Admit vendors" });
    expect((addonLadder(plain.body) as unknown as { levelDescriptions: unknown }).levelDescriptions)
      .toEqual({ member: "Reads vendors.", editor: "Edits vendors.", manager: "Runs vendors." });
    state.asked = [];
    const german = await read(ladders, "?locale=de");
    expect(addonLadder(german.body).duties[0]).toMatchObject({ label: "[de] Admit vendors", description: "[de] May admit a vendor." });
    expect((addonLadder(german.body) as unknown as { levelDescriptions: unknown }).levelDescriptions)
      .toEqual({ member: "[de] Reads vendors.", editor: "[de] Edits vendors.", manager: "[de] Runs vendors." });
    // The level descriptions travel in the same batch as the duty texts: one request per ladder.
    expect(state.asked.filter((input) => input.ctx === `${LADDER} duty`)).toHaveLength(1);
    expect(state.asked).toContainEqual(expect.objectContaining({ locale: "de", sourceLocale: "en", ctx: `${LADDER} duty` }));
    expect((await read(ladders, "?locale=xx-nonsense")).status).toBe(400);
  });

  it("lists Core's accounting ladder on every Site, without duties, grantable by nobody but the Admin here", async () => {
    state.actor = people.manager;
    const { body } = await read(ladders, "");
    expect(body.ladders.map((entry: { ladder: string }) => entry.ladder)).toEqual([PHI_CORE_ACCOUNTING_LADDER, LADDER]);
    expect(body.ladders[0]).toEqual({
      ladder: PHI_CORE_ACCOUNTING_LADDER, label: "Accounting", sourceLocale: null, levels: 1 | 8, levelDescriptions: PHI_CORE_LADDER_LEVEL_DESCRIPTIONS[PHI_CORE_ACCOUNTING_LADDER], duties: [], grantableLevelMax: 0,
    });
    // The Add-on without levels has no ladder and is not listed.
    expect(body.ladders[1]).toMatchObject({ ladder: LADDER, label: "Grant reads", levels: 13 });
  });

  it("names Core's ladder in the reader's language and an Add-on's by its package name, untranslated", async () => {
    state.actor = people.manager;
    state.asked = [];
    const { body } = await read(ladders, "?locale=de");
    expect(body.ladders.map((entry: { label: string }) => entry.label)).toEqual(["[de] Accounting", "Grant reads"]);
    expect(state.asked).toContainEqual(expect.objectContaining({ locale: "de", sourceLocale: "en", msgs: ["Accounting"], ctx: "Web UI label" }));
    const held = await read(holders, `?ladder=${encodeURIComponent(LADDER)}&locale=de`);
    expect(held.body).toMatchObject({ ladder: LADDER, label: "Grant reads" });
    expect((await read(holders, `?ladder=${encodeURIComponent(LADDER)}&locale=xx-nonsense`)).status).toBe(400);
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
    expect(self).toEqual({ [people.manager]: true, [people.editor]: false, [people.author]: false, [customer]: false });
  });

  it("marks a holder whose grant counts as less (a level not offered) or not at all (not Staff), and says why", async () => {
    state.actor = people.manager;
    const { body } = await read(holders, `?ladder=${encodeURIComponent(LADDER)}`);
    expect(body.levels).toBe(13);
    const rows = Object.fromEntries(body.holders.map((row: { userId: number }) => [row.userId, row]));
    expect(rows[people.editor]).toMatchObject({ level: 7, inactive: false, inactiveReason: null });
    // Author is not offered: the grant counts as Member, the origin keeps what was granted.
    expect(rows[people.author]).toMatchObject({ level: 1, inactive: true, inactiveReason: "level", origins: [{ level: 3 }] });
    expect(rows[customer]).toMatchObject({ inactive: true, inactiveReason: "staff" });
  });

  it("lets plain Staff read their own standing, with why it does not count, and nobody else's", async () => {
    state.actor = people.author;
    const own = await read(standing, `/standing?userId=${people.author}`);
    expect(own.status).toBe(200);
    expect(own.body.standing.ladders).toContainEqual(expect.objectContaining({ ladder: LADDER, level: 1, inactiveReason: "level" }));
    state.actor = people.editor;
    const mine = await read(standing, `/standing?userId=${people.editor}`);
    expect(mine.body.standing.ladders).toContainEqual(expect.objectContaining({ ladder: LADDER, level: 7, inactiveReason: null }));
    expect((await read(standing, `/standing?userId=${people.author}`)).status).toBe(403);
    state.actor = people.admin;
    const other = await read(standing, `/standing?userId=${customer}`);
    expect(other.body.standing.ladders).toContainEqual(expect.objectContaining({ ladder: LADDER, level: 0, inactiveReason: "staff" }));
  });

  it("evaluates the effective level: the highest offered one below a grant, and nothing for a customer", async () => {
    const author = await getEffectiveUserSiteAuthorization(people.author, site.id);
    expect(author.levelClaims).toContainEqual({ ladder: LADDER, level: 1, duties: 0 });
    expect((await getEffectiveUserSiteAuthorization(customer, site.id)).levelClaims).toEqual([]);
    expect((await read(holders, `?ladder=${encodeURIComponent("@pgtest/grant-plain")}`)).status).toBe(404);
  });

  it("grants only levels the ladder offers, to Staff only, and always takes a grant back", async () => {
    state.actor = people.admin;
    expect(await write(grant, "PUT", { userId: people.staff, grant: { ladder: LADDER, level: 3, duties: 0 } }))
      .toEqual({ status: 409, body: { error: "level_not_offered" } });
    expect(await write(grant, "PUT", { userId: people.staff, grant: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: 7, duties: 0 } }))
      .toEqual({ status: 409, body: { error: "level_not_offered" } });
    expect(await write(grant, "PUT", { userId: customer, grant: { ladder: LADDER, level: 1, duties: 0 } }))
      .toEqual({ status: 409, body: { error: "not_staff" } });
    expect(await write(grant, "PUT", { userId: people.staff, grant: { ladder: "@pgtest/grant-plain", level: 1, duties: 0 } }))
      .toEqual({ status: 404, body: { error: "ladder_unknown" } });
    const granted = await write(grant, "PUT", { userId: people.staff, grant: { ladder: LADDER, level: 7, duties: 0 } });
    expect(granted.status).toBe(200);
    expect(granted.body.grant).toMatchObject({ ladder: LADDER, level: 7 });
    expect(await write(revoke, "DELETE", { userId: customer, ladder: LADDER })).toEqual({ status: 200, body: { userId: customer, grant: null } });
    expect(await write(revoke, "DELETE", { userId: people.staff, ladder: LADDER })).toEqual({ status: 200, body: { userId: people.staff, grant: null } });
  });

  it("lets a Team carry only a level the ladder offers, and keeps an entry left as it was", async () => {
    state.actor = people.admin;
    const entry = (maxLevel: number) => ({ groupId: team, coreRoleFlags: 0, ladders: [{ ladder: LADDER, maxLevel, duties: [] }] });
    expect(await write(putTeam, "PUT", entry(3))).toEqual({ status: 409, body: { error: "level_not_offered", ladder: LADDER } });
    expect((await write(putTeam, "PUT", entry(7))).status).toBe(200);
    // An entry stored before the ladder stopped offering its level stays while nobody changes it.
    const pool = await requirePhiTestDatabase();
    const client = await pool.connect();
    try {
      await writePhiTeamGrants(client, { siteId: site.id, grants: entry(3) as never, grantedByUserId: null });
    } finally {
      client.release();
    }
    expect((await write(putTeam, "PUT", { ...entry(3), coreRoleFlags: PhiBaseRole.Supporter })).status).toBe(200);
    expect((await write(putTeam, "PUT", { groupId: team, coreRoleFlags: 0, ladders: [] })).status).toBe(200);
  });
});
