import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Pool } from "pg";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";
import { PhiSiteGroupKind } from "@phis/contracts/site-groups";

/*
 * `phis grant` holds the operator to the model's own rules, as the routes hold everybody: a level the ladder
 * offers, a ladder that exists (an Add-on without `levels` has none), and a grantee who is Staff.
 */
const DESK = "@pgtest/cli-desk";
const PLAIN = "@pgtest/cli-plain";
vi.mock("./addons.mts", () => ({
  readAddonDesiredStateForChange: () => ({
    state: {
      formatVersion: 1,
      addons: [
        // Member and Editor only.
        { addonId: DESK, flags: 1, manifest: { addonId: DESK, levels: 1 | 4 } },
        { addonId: PLAIN, flags: 1, manifest: { addonId: PLAIN } },
      ],
    },
    invalid: [],
  }),
}));
vi.mock("../lib/addons/manifest.ts", () => ({ validatePhisAddonManifest: (manifest: unknown) => ({ manifest, issues: [] }) }));

import {
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { loadPhiLadderGrant } from "../db/ladder-grants.mts";
import { PHI_CORE_ACCOUNTING_LADDER } from "../lib/authorization.ts";
import { runPhisGrantCommand } from "./grants.mts";

const configured = process.env.PHIS_PG_TEST === "1";
const flags = (entries: Record<string, string>) => new Map<string, string | boolean>(Object.entries(entries));

describe.skipIf(!configured)("phis grant", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let staff = 0;
  let accountant = 0;
  let customer = 0;

  const grant = (command: string, entries: Record<string, string>, lists = new Map<string, string[]>()) =>
    runPhisGrantCommand("/unused", pool, command, flags({ site: site.key, ...entries }), lists);
  const claim = (userId: number, roleFlags: number) => pool.query(
    `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
    [userId, site.id, PHI_CORE_ROLE_PROVIDER_ID, roleFlags],
  );

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("cli-grants");
    staff = await createPhiTestUser(site);
    accountant = await createPhiTestUser(site);
    customer = await createPhiTestUser(site);
    await claim(staff, PhiBaseRole.Staff);
    await claim(accountant, PhiBaseRole.Staff | PhiBaseRole.Accountant);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE site_id = $1`, [site.id]);
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("sets only a level the ladder offers", async () => {
    await expect(grant("set", { user: String(staff), ladder: DESK, level: "author" })).rejects.toThrow(/does not offer level 3/u);
    await expect(grant("set", { user: String(staff), ladder: DESK, level: "manager" })).rejects.toThrow(/does not offer level 15/u);
    await expect(grant("set", { user: String(accountant), ladder: PHI_CORE_ACCOUNTING_LADDER, level: "editor" })).rejects.toThrow(/does not offer/u);
    await grant("set", { user: String(staff), ladder: DESK, level: "editor" });
    expect(await loadPhiLadderGrant(pool, site.id, staff, DESK)).toMatchObject({ level: 7 });
    await grant("set", { user: String(accountant), ladder: PHI_CORE_ACCOUNTING_LADDER, level: "manager" });
  });

  it("knows no ladder of an Add-on that declares no levels", async () => {
    await expect(grant("set", { user: String(staff), ladder: PLAIN, level: "member" })).rejects.toThrow(/no ladder of this Site/u);
  });

  it("grants nothing to somebody who is not Staff, and takes a grant back from anybody", async () => {
    await expect(grant("set", { user: String(customer), ladder: DESK, level: "member" })).rejects.toThrow(/not Staff/u);
    await pool.query(
      `INSERT INTO phis.site_ladder_grants (site_id, user_id, ladder_key, level, duties) VALUES ($1, $2, $3, 1, 0)`,
      [site.id, customer, DESK],
    );
    const removed = await grant("remove", { user: String(customer), ladder: DESK });
    expect(removed.data).toMatchObject({ changed: true });
  });

  it("lets a Team carry only a level the ladder offers", async () => {
    const team = await createPhiTestGroup(site, "cli-team", PhiSiteGroupKind.Team);
    await expect(grant("team", { group: String(team), ladder: DESK, "max-level": "author" })).rejects.toThrow(/does not offer level 3/u);
    const set = await grant("team", { group: String(team), ladder: DESK, "max-level": "editor" });
    expect(set.data).toMatchObject({ changed: true });
  });
});
