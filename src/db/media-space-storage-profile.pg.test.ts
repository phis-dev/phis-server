import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";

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
 * A group Space's quota and Storage Profile through `PATCH /api/site/media/spaces/<address>`, as the
 * groups administration writes them: the Admin points a group's Space at another offered Profile and sizes
 * it, a group's Manager sizes it up to the ceiling and never chooses the Profile, a CDN or paused Profile
 * is refused, and a refused request leaves no Space behind.
 */

const state = vi.hoisted(() => ({ site: null as unknown, actor: 0, notReady: null as string | null }));
vi.mock("@/lib/guards/site-admin-api", async () => {
  const { getEffectiveUserSiteAuthorization } = await import("@/db/user-site-memberships");
  const context = async () => {
    const site = state.site as { id: number; key: string };
    return {
      context: { site, session: { userId: state.actor }, siteRole: await getEffectiveUserSiteAuthorization(state.actor, site.id) },
      error: null,
    };
  };
  return { requireSiteAuthenticatedApiContext: context };
});
// Which Instances serve is the dev database's, not this suite's: the Instance check is its own test.
vi.mock("@/lib/media-storage-readiness", () => ({
  checkPhisStorageProviderReadiness: async (_pool: unknown, providerId: string) => {
    if (state.notReady === providerId) throw new Error(`Provider ${providerId} is not installed on 1 of 1 serving Instance(s).`);
    return { servingInstances: 1 };
  },
}));

import { PATCH } from "@/app/api/site/media/spaces/[address]/route";
import { GET as listGroups } from "@/app/api/site/groups/route";
import { getGroupMediaSpace } from "./media-spaces";

function patch(address: string, body: unknown) {
  return PATCH(
    new NextRequest(`https://server.test/api/site/media/spaces/${address}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ address }) },
  );
}

describe("a group Space's quota and Storage Profile", () => {
  let site: PhiTestSite;
  let admin: number;
  let manager: number;
  let group: number;
  let fresh: number;
  let s3: number;

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("space-profile");
    state.site = site;
    admin = await createPhiTestUser(site);
    manager = await createPhiTestUser(site);
    await pool.query(
      `INSERT INTO phis.user_site_role_claims (user_id, site_id, provider_id, role_flags) VALUES ($1, $2, $3, $4)`,
      [admin, site.id, PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole.Admin],
    );
    group = await createPhiTestGroup(site, "pgtest-profile-group");
    fresh = await createPhiTestGroup(site, "pgtest-profile-fresh");
    await addPhiTestGroupMember({ site, groupId: group, userId: manager, membershipFlags: PhiGroupMembershipFlags.Manager });
    // Group Spaces on, a ceiling of 10 MiB for what a Manager may set.
    await pool.query(
      `INSERT INTO phis.site_media_config (site_id, flags, max_group_quota_bytes) VALUES ($1, 2, 10485760)
       ON CONFLICT (site_id) DO UPDATE SET flags = 2, max_group_quota_bytes = 10485760`,
      [site.id],
    );
    const { rows } = await pool.query<{ id: number; key: string }>(
      `INSERT INTO phis.media_storage_profiles (site_id, key, provider_id, config, flags)
       VALUES ($1, 'pgtest-s3', '@phis/storage-s3/s3', '{}'::jsonb, 0),
              ($1, 'pgtest-paused', '@phis/storage-s3/s3', '{}'::jsonb, 1),
              ($1, 'pgtest-cdn', '@phis/storage-s3/s3', '{}'::jsonb, 2)
       RETURNING id, key`,
      [site.id],
    );
    s3 = rows.find((row) => row.key === "pgtest-s3")!.id;
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("lets the Admin point a group without a Space at another Profile, which makes the Space", async () => {
    state.actor = admin;
    expect(await getGroupMediaSpace(site.id, fresh)).toBeNull();
    const answer = await patch(`group:${fresh}`, { storageProfile: "pgtest-s3" });
    expect(answer.status).toBe(200);
    expect((await answer.json()).space).toMatchObject({ address: `group:${fresh}`, kind: "group" });
    expect((await getGroupMediaSpace(site.id, fresh))?.defaultStorageProfileId).toBe(s3);
  });

  it("refuses a CDN, a paused or an unknown Profile, and makes no Space for the refusal", async () => {
    state.actor = admin;
    for (const key of ["pgtest-cdn", "pgtest-paused", "nope"]) {
      const answer = await patch(`group:${group}`, { storageProfile: key });
      expect(answer.status).toBe(400);
      expect((await answer.json()).error).toBe("invalid_storage_profile");
    }
    expect(await getGroupMediaSpace(site.id, group)).toBeNull();
  });

  it("refuses a Profile whose Provider a serving Instance lacks", async () => {
    state.actor = admin;
    state.notReady = "@phis/storage-s3/s3";
    try {
      const answer = await patch(`group:${group}`, { storageProfile: "pgtest-s3" });
      expect(answer.status).toBe(409);
      expect((await answer.json()).error).toBe("storage_provider_not_ready");
    } finally {
      state.notReady = null;
    }
  });

  it("refuses a Profile that the Site does not offer", async () => {
    state.actor = admin;
    const pool = await requirePhiTestDatabase();
    await pool.query(`UPDATE phis.site_media_config SET allowed_storage_profile_ids = ARRAY[$2]::int[] WHERE site_id = $1`, [
      site.id, site.storageProfileId,
    ]);
    try {
      const answer = await patch(`group:${group}`, { storageProfile: "pgtest-s3" });
      expect(answer.status).toBe(400);
      expect((await answer.json()).details.join(" ")).toMatch(/not among the offered/);
    } finally {
      await pool.query(`UPDATE phis.site_media_config SET allowed_storage_profile_ids = ARRAY[]::int[] WHERE site_id = $1`, [site.id]);
    }
  });

  it("refuses the Profile to a group's Manager, who still sizes the Space up to the ceiling", async () => {
    state.actor = manager;
    const profile = await patch(`group:${group}`, { storageProfile: "pgtest-s3" });
    expect(profile.status).toBe(403);
    expect((await profile.json()).error).toBe("space_forbidden");
    // Over the ceiling, and "Site default" -- which is no ceiling at all -- are both above it.
    expect((await patch(`group:${group}`, { quotaBytes: 20 * 1_048_576 })).status).toBe(403);
    const unbounded = await patch(`group:${group}`, { quotaBytes: null });
    expect(unbounded.status).toBe(403);
    expect((await unbounded.json()).error).toBe("quota_ceiling_exceeded");
    expect(await getGroupMediaSpace(site.id, group)).toBeNull();
    const sized = await patch(`group:${group}`, { quotaBytes: 5 * 1_048_576 });
    expect(sized.status).toBe(200);
    expect((await getGroupMediaSpace(site.id, group))?.quotaBytes).toBe(5 * 1_048_576);
  });

  it("lets the Admin set both at once, hand the quota back to the Site default, and pass the ceiling", async () => {
    state.actor = admin;
    const both = await patch(`group:${group}`, { storageProfile: "pgtest-s3", quotaBytes: 50 * 1_048_576 });
    expect(both.status).toBe(200);
    expect(await getGroupMediaSpace(site.id, group)).toMatchObject({ defaultStorageProfileId: s3, quotaBytes: 50 * 1_048_576 });
    expect((await patch(`group:${group}`, { quotaBytes: null })).status).toBe(200);
    expect((await getGroupMediaSpace(site.id, group))?.quotaBytes).toBeNull();
    // Keeping the Profile a Space already writes to is no change, even once that Profile is paused.
    const pool = await requirePhiTestDatabase();
    await pool.query(`UPDATE phis.media_storage_profiles SET flags = 1 WHERE id = $1`, [s3]);
    try {
      expect((await patch(`group:${group}`, { storageProfile: "pgtest-s3" })).status).toBe(200);
    } finally {
      await pool.query(`UPDATE phis.media_storage_profiles SET flags = 0 WHERE id = $1`, [s3]);
    }
  });

  it("refuses an empty body and a malformed value", async () => {
    state.actor = admin;
    expect((await patch(`group:${group}`, {})).status).toBe(400);
    expect((await (await patch(`group:${group}`, { storageProfile: "" })).json()).error).toBe("invalid_storage_profile");
    expect((await (await patch(`group:${group}`, { quotaBytes: -1 })).json()).error).toBe("invalid_quota");
  });

  it("reports each group's Profile to administration and to nobody else", async () => {
    state.actor = admin;
    const site_ = await listGroups(new NextRequest("https://server.test/api/site/groups?scope=site"));
    const rows = (await site_.json()).rows as { id: number; spaceStorageProfile?: string | null }[];
    expect(rows.find((row) => row.id === group)?.spaceStorageProfile).toBe("pgtest-s3");
    state.actor = manager;
    const mine = await listGroups(new NextRequest("https://server.test/api/site/groups"));
    const own = ((await mine.json()).rows as { id: number }[]).find((row) => row.id === group);
    expect(own).toBeDefined();
    expect(own).not.toHaveProperty("spaceStorageProfile");
  });
});
