import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyPhisAddonSchema, dropPhisAddonSchema } from "./server-addon-schema.mts";
import { removePhiLadderGrant, writePhiLadderGrant, writePhiTeamGrants } from "./ladder-grants.mts";
import { getPhisConfigSync } from "@/lib/config";
import { PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";
import { buildPhisAddonCapabilities } from "@/lib/addons/capabilities";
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
import type { PhisAddonManifestV1 } from "@/lib/addons/contract";

/**
 * A query guarded by a level or a duty (`requires`, `alsoAllowedBy`; 0.12), running against a real database.
 *
 * That the guard holds: a caller below the level is refused, loudly rather than with the silent zero the
 * row ladder gives. That it makes a table nobody owns writable at all, by whoever stands high enough on the
 * Add-on's ladder. And that the standing is folded from the person's own grant and their Teams' -- Team
 * level capped by the Team's highest level, a duty held from the Team level it names -- with the Admin
 * holding every level and duty and nobody else holding anything by a Core role.
 */

const SCHEMA = "phis_addon_pgtest_queryroles";
const ADDON = "@pgtest/queryroles";

const target = {
  schemaName: SCHEMA,
  descriptor: {
    descriptorVersion: 1 as const,
    version: 1,
    tables: [
      {
        // No owner and no group: the rows belong to the Add-on, not to a person.
        name: "category",
        siteScoped: true,
        columns: [
          { name: "id", type: "identity" as const },
          { name: "label", type: "string" as const, maxLength: 64 },
        ],
        primaryKey: ["id"],
      },
      {
        // Owned and not grouped: the row is the writer's, and no membership level reaches over it.
        name: "review",
        siteScoped: true,
        ownerScoped: true,
        columns: [
          { name: "id", type: "identity" as const },
          { name: "body", type: "string" as const, maxLength: 200 },
        ],
        primaryKey: ["id"],
      },
    ],
  },
};

const manifest = {
  manifestVersion: 1, name: "Test Add-on",
  addonId: ADDON,
  packageName: ADDON,
  // Member, Author and Editor: the levels the queries below ask for.
  levels: 1 | 2 | 4,
  levelDescriptions: { member: "Read.", author: "Add.", editor: "Change." },
  packageVersion: "0.1.0",
  serverAbi: "1",
  capabilities: [],
  serviceProviders: [],
  requiredCoreCapabilities: ["@phis/server/data:v1"],
  apiRoutes: [],
  hooks: [],
  jobs: [],
  settings: [],
  sourceLocale: "en",
  duties: [{ bit: 0, label: "Moderate", description: "Removes other people's reviews." }],
  schema: target.descriptor,
  queries: {
    parameters: {
      all: [],
      add: [{ name: "label", type: "text" }],
      rename: [{ name: "id", type: "bigInteger" }, { name: "label", type: "text" }],
      write_review: [{ name: "body", type: "text" }],
      all_reviews: [],
      drop_review: [{ name: "id", type: "bigInteger" }],
    },
    queries: [
      { kind: "select", name: "all", table: "category", limit: 25 },
      {
        kind: "insert",
        name: "add",
        table: "category",
        requires: [{ ladder: ADDON, minLevel: "author" }],
        values: [{ column: "label", value: { kind: "parameter", name: "label" } }],
      },
      {
        kind: "update",
        name: "rename",
        table: "category",
        requires: [{ ladder: ADDON, minLevel: "editor" }],
        set: [{ column: "label", value: { kind: "parameter", name: "label" } }],
        idParameter: "id",
      },
      {
        kind: "insert",
        name: "write_review",
        table: "review",
        values: [{ column: "body", value: { kind: "parameter", name: "body" } }],
      },
      { kind: "select", name: "all_reviews", table: "review", limit: 25 },
      {
        // The other direction to `requires`: the row is judged first, and a caller the row ladder turned
        // down is let through on the duty. The writer keeps reaching their own without holding any.
        kind: "delete",
        name: "drop_review",
        table: "review",
        alsoAllowedBy: [{ ladder: ADDON, duty: 0 }],
        idParameter: "id",
      },
    ],
  },
  migrationVersion: 1,
} as unknown as PhisAddonManifestV1;

let migrationPool: Pool;

describe("a query that requires a level or a duty", () => {
  let site: PhiTestSite;
  let vendor: number;
  let curator: number;
  let nobody: number;

  function data(actorUserId: number | null) {
    return buildPhisAddonCapabilities({
      manifest,
      manifestDigest: "pgtest-queryroles",
      siteId: site.id,
      actorUserId,
    }).data!;
  }

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("addon-query-roles");
    vendor = await createPhiTestUser(site);
    curator = await createPhiTestUser(site);
    nobody = await createPhiTestUser(site);

    await pool.query(
      `INSERT INTO phis.server_addons
         (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
       VALUES ($1, $1, '0.1.0', '1', repeat('0', 64), 'pgtest')
       ON CONFLICT (addon_id) DO NOTHING`,
      [ADDON],
    );
    // Nobody who is not Staff holds a level (customers hold none): the ladder's holders are Staff.
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $3, $4, $5), ($2, $3, $4, $5)`,
      [vendor, curator, site.id, PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole.Staff],
    );
    // vendor: Author; curator: Editor with the moderation duty.
    await writePhiLadderGrant(pool, { siteId: site.id, userId: vendor, grant: { ladder: ADDON, level: 3, duties: 0 }, grantedByUserId: null });
    await writePhiLadderGrant(pool, { siteId: site.id, userId: curator, grant: { ladder: ADDON, level: 7, duties: 1 }, grantedByUserId: null });

    const config = getPhisConfigSync().database;
    if (!config?.migrationUri || !config.uri) {
      throw new Error("These tests need database.migrationUri and database.uri.");
    }
    const servingRole = decodeURIComponent(new URL(config.uri).username);
    migrationPool = new Pool({ connectionString: config.migrationUri });
    const client = await migrationPool.connect();
    try {
      await dropPhisAddonSchema(client, SCHEMA);
      await applyPhisAddonSchema(client, target, servingRole);
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    if (migrationPool) {
      const client = await migrationPool.connect();
      try {
        await dropPhisAddonSchema(client, SCHEMA);
      } finally {
        client.release();
      }
      await migrationPool.end();
    }
    await pool.query(`DELETE FROM phis.site_ladder_grants WHERE ladder_key = $1`, [ADDON]);
    await dropPhiTestSites();
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [ADDON]);
    await closePhiTestPool();
  });

  it("refuses the insert to somebody who holds no level, and says why", async () => {
    await expect(data(nobody).insert("add", { label: "crm" }))
      .rejects.toThrow(/requires a level or duty/);
  });

  it("lets the holder through, and anybody higher on the ladder", async () => {
    expect(await data(vendor).insert("add", { label: "crm" })).toMatchObject({ label: "crm" });
    expect(await data(curator).insert("add", { label: "fonts" })).toMatchObject({ label: "fonts" });
  });

  it("writes a row nobody owns, which without a level nobody could change", async () => {
    const added = await data(vendor).insert("add", { label: "before" });
    const id = String(added!.id);
    await expect(data(vendor).update("rename", { id, label: "after" }))
      .rejects.toThrow(/requires a level or duty/);
    expect(await data(curator).update("rename", { id, label: "after" }))
      .toMatchObject({ label: "after" });
  });

  it("lets the writer reach their own row without holding anything", async () => {
    const written = await data(nobody).insert("write_review", { body: "mine" });
    expect(await data(nobody).delete("drop_review", { id: String(written!.id) }))
      .toMatchObject({ body: "mine" });
  });

  it("lets a duty stand in where the row ladder said no", async () => {
    const written = await data(nobody).insert("write_review", { body: "moderated" });
    const id = String(written!.id);
    expect(await data(vendor).delete("drop_review", { id })).toBeNull();
    expect(await data(curator).delete("drop_review", { id })).toMatchObject({ body: "moderated" });
  });

  it("lets a Site Admin through every guard with no grant, and neither a Maintainer nor an Admin of another Site", async () => {
    const pool = await requirePhiTestDatabase();
    const siteAdmin = await createPhiTestUser(site);
    const maintainer = await createPhiTestUser(site);
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4), ($5, $2, $3, $6)`,
      [siteAdmin, site.id, PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole.Admin, maintainer, PhiBaseRole.Maintainer],
    );
    const added = await data(siteAdmin).insert("add", { label: "admin-made" });
    expect(await data(siteAdmin).update("rename", { id: String(added!.id), label: "admin-renamed" }))
      .toMatchObject({ label: "admin-renamed" });
    await expect(data(maintainer).insert("add", { label: "no" })).rejects.toThrow(/requires a level or duty/);

    const otherSite = await createPhiTestSite("addon-query-roles-other");
    const stranger = await createPhiTestUser(otherSite);
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
      [stranger, otherSite.id, PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole.Admin],
    );
    await expect(data(stranger).insert("add", { label: "no" })).rejects.toThrow(/requires a level or duty/);
  });

  it("folds a Team's grant: min(highest level, Team level), the duty from its Team level, nothing from a Project", async () => {
    const pool = await requirePhiTestDatabase();
    const team = await createPhiTestGroup(site, "query-levels-team", 1);
    const project = await createPhiTestGroup(site, "query-levels-project", 3);
    const editorMember = await createPhiTestUser(site);
    const authorMember = await createPhiTestUser(site);
    // Joining a Team makes an account Staff (a Team never carries Staff itself).
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $3, $4, $5), ($2, $3, $4, $5)`,
      [editorMember, authorMember, site.id, PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole.Staff],
    );
    await addPhiTestGroupMember({ site, groupId: team, userId: editorMember, membershipFlags: 15 });
    await addPhiTestGroupMember({ site, groupId: team, userId: authorMember, membershipFlags: 3 });
    await addPhiTestGroupMember({ site, groupId: project, userId: authorMember, membershipFlags: 15 });
    const client = await pool.connect();
    try {
      for (const groupId of [team, project]) {
        await writePhiTeamGrants(client, {
          siteId: site.id, grantedByUserId: null,
          grants: { groupId, coreRoleFlags: 0, ladders: [{ ladder: ADDON, maxLevel: 7, duties: [{ duty: 0, minTeamLevel: 7 }] }] },
        });
      }
    } finally {
      client.release();
    }
    const added = await data(vendor).insert("add", { label: "team" });
    // Team level Manager, capped at Editor: renames, and holds the duty.
    expect(await data(editorMember).update("rename", { id: String(added!.id), label: "team-renamed" }))
      .toMatchObject({ label: "team-renamed" });
    // Team level Author: adds but does not rename, and has no duty; the Project's grant carries nothing.
    expect(await data(authorMember).insert("add", { label: "by-author" })).toMatchObject({ label: "by-author" });
    await expect(data(authorMember).update("rename", { id: String(added!.id), label: "no" }))
      .rejects.toThrow(/requires a level or duty/);
    const written = await data(nobody).insert("write_review", { body: "team-moderated" });
    expect(await data(authorMember).delete("drop_review", { id: String(written!.id) })).toBeNull();
    expect(await data(editorMember).delete("drop_review", { id: String(written!.id) })).toMatchObject({ body: "team-moderated" });
    // A retired Team carries nothing from that moment.
    await pool.query(`UPDATE phis.site_groups SET retired_at = NOW() WHERE id = $1`, [team]);
    await expect(data(editorMember).update("rename", { id: String(added!.id), label: "retired" }))
      .rejects.toThrow(/requires a level or duty/);
  });

  it("stops the moment the grant is taken away", async () => {
    await removePhiLadderGrant(await requirePhiTestDatabase(), { siteId: site.id, userId: vendor, ladder: ADDON });
    await expect(data(vendor).insert("add", { label: "too late" }))
      .rejects.toThrow(/requires a level or duty/);
  });

  it("refuses a caller with no actor at all before it looks at levels", async () => {
    const anonymous = buildPhisAddonCapabilities({
      manifest,
      manifestDigest: "pgtest-queryroles",
      siteId: site.id,
      actorUserId: null,
      unauthenticated: true,
    }).data!;
    await expect(anonymous.insert("add", { label: "hook" }))
      .rejects.toThrow(/no actor behind it/);
  });
});
