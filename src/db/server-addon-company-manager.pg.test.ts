import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const ADDON = "@pgtest/company-manager";

// The Add-on is available on the Site, so a membership in its group counts as a claim.
vi.mock("@/lib/addons/capability-snapshot", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/addons/capability-snapshot")>(),
  readAvailablePhisProviderIds: async () => new Set([ADDON]),
}));

import { buildPhisAddonCapabilities } from "@/lib/addons/capabilities";
import { PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";
import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";
import { writePhiLadderGrant } from "./ladder-grants.mts";
import { getPool } from "@/lib/db";
import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import type { PhisAddonManifestV1 } from "@/lib/addons/contract";

/**
 * A vendor's contact runs their own firm's group: the Manager of an Add-on's Company group adds and removes
 * colleagues through `groups:v1` without meeting the writer's `requires` -- below Manager, never a Manager's
 * row, never themselves. A Project's Manager gets nothing of the kind.
 */
describe("a Company group's Manager administering colleagues through groups:v1", () => {
  let site: PhiTestSite;
  const people = { curator: 0, contact: 0, colleague: 0, other: 0 };
  let company = 0;
  let project = 0;

  const manifest = {
    manifestVersion: 1, name: "Test Add-on", addonId: ADDON, packageName: ADDON, levels: 15, sourceLocale: "en", levelDescriptions: { member: "Read.", author: "Add.", editor: "Change.", manager: "Manage." }, packageVersion: "0.1.0", serverAbi: "1",
    capabilities: [], serviceProviders: [], requiredCoreCapabilities: ["@phis/server/groups:v1"],
    apiRoutes: [], hooks: [], jobs: [], settings: [], groups: [], schema: null, queries: null, migrationVersion: 1,
    groupWriter: { requires: [{ ladder: ADDON, minLevel: "manager" }] },
  } as unknown as PhisAddonManifestV1;
  const groups = (actorUserId: number) => buildPhisAddonCapabilities({
    manifest, manifestDigest: "pgtest-company-manager", siteId: site.id, siteKey: site.key, actorUserId,
  }).groups!;
  async function level(groupId: number, userId: number) {
    const { rows } = await getPool().query<{ flags: number | null }>(
      `SELECT bit_or(membership_flags)::int AS flags FROM phis.site_group_members WHERE group_id = $1 AND user_id = $2`,
      [groupId, userId],
    );
    return rows[0]?.flags ?? 0;
  }

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("company-manager");
    for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createPhiTestUser(site);
    await pool.query(
      `INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
       VALUES ($1, $1, '0.1.0', '1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`,
      [ADDON],
    );
    // Nobody who is not Staff holds a level (customers hold none): the curator is Staff.
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
      [people.curator, site.id, PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole.Staff],
    );
    await writePhiLadderGrant(pool, {
      siteId: site.id, userId: people.curator, grant: { ladder: ADDON, level: 15, duties: 0 }, grantedByUserId: null,
    });
    company = (await groups(people.curator).create({ key: "vendor-acme", name: "Acme", kind: 2 })).id;
    project = (await groups(people.curator).create({ key: "project-x", name: "X", kind: 3 })).id;
    await groups(people.curator).addMember({ groupId: company, userId: people.contact, level: "manager" });
    await groups(people.curator).addMember({ groupId: project, userId: people.contact, level: "manager" });
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.site_groups WHERE provider_id = $1`, [ADDON]);
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE ladder_key = $1`, [ADDON]);
    await dropPhiTestSites();
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [ADDON]);
    await closePhiTestPool();
  });

  it("lets the contact add and remove a colleague below Manager", async () => {
    expect(await groups(people.contact).addMember({ groupId: company, userId: people.colleague, level: "editor" })).toBe(true);
    expect(await level(company, people.colleague)).toBe(PhiGroupMembershipFlags.Editor);
    expect(await groups(people.contact).removeMember({ groupId: company, userId: people.colleague })).toBe(true);
    expect(await level(company, people.colleague)).toBe(0);
  });

  it("keeps the Manager level, the contact's own row and other kinds with the writer", async () => {
    await expect(groups(people.contact).addMember({ groupId: company, userId: people.colleague, level: "manager" }))
      .rejects.toThrow(/does not meet the policy/);
    await expect(groups(people.contact).removeMember({ groupId: company, userId: people.contact }))
      .rejects.toThrow(/does not meet the policy/);
    await expect(groups(people.contact).addMember({ groupId: project, userId: people.colleague, level: "member" }))
      .rejects.toThrow(/does not meet the policy/);
    await expect(groups(people.other).addMember({ groupId: company, userId: people.colleague, level: "member" }))
      .rejects.toThrow(/does not meet the policy/);
  });
});
