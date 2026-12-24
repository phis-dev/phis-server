import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestGroupSpace,
  createPhiTestSite,
  createPhiTestUploadSession,
  createPhiTestUser,
  createPhiTestUserSpace,
  createPhiTestAddonSpace,
  dropPhiTestSites,
  readPhiTestSpaceBytes,
  requirePhiTestDatabase,
  PHI_TEST_SITE_KEY_PREFIX,
  type PhiTestSite,
} from "../../test/pg/harness";
import { createPhiCliSite } from "./cli-sites.mts";
import {
  changeMediaSpaceUsedBytesWithDb,
  readSiteMediaFiguresWithDb,
  readSiteMediaRoomWithDb,
  readSiteMediaUsageWithDb,
  setSiteMediaLimitWithDb,
} from "./media-space-quota.mts";
import { commitMediaUploadSessionByToken } from "./media";
import { releaseMediaSpaceReservation, reserveMediaSpaceQuota } from "./media-spaces";
import { PHI_MEDIA_SITE_LIMIT_NOTICE, settlePhiMediaSiteLimitNotices, readOpenPhiCoreNoticeCells } from "@/lib/notices/core-conditions";

const configured = process.env.PHIS_PG_TEST === "1";

/*
 * The operator's limit on a Site's whole media library. Only PostgreSQL can decide the sum over the Spaces
 * and whether the row lock really lets one of two uploads into different Spaces through.
 */
describe.skipIf(!configured)("the Site's media limit", () => {
  let site: PhiTestSite;
  let userId: number;

  beforeAll(async () => {
    await dropPhiTestSites();
  });

  beforeEach(async () => {
    site = await createPhiTestSite("medialimit");
    userId = await createPhiTestUser(site);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await (await requirePhiTestDatabase()).query(`DELETE FROM phis.server_addons WHERE addon_id = '@pgtest/limit'`);
    await closePhiTestPool();
  });

  const limit = async (bytes: number | null) => setSiteMediaLimitWithDb(await requirePhiTestDatabase(), site.id, bytes);
  const room = async () => readSiteMediaRoomWithDb(await requirePhiTestDatabase(), site.id);

  it("lets an exact fit in and refuses one byte over, leaving the Space as it was", async () => {
    await limit(1_000);
    const spaceId = await createPhiTestGroupSpace(site);
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 1_001 })).toBe("site-full");
    expect(await readPhiTestSpaceBytes(spaceId)).toEqual({ used: 0, reserved: 0 });
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 1_000 })).toBe("reserved");
    expect(await reserveMediaSpaceQuota({ spaceId: site.siteSpaceId, bytes: 1 })).toBe("site-full");
    expect(await room()).toBe(0);
  });

  it("answers the Site before the Space, and the Space where only it is full", async () => {
    const spaceId = await createPhiTestGroupSpace(site, 10);
    await limit(1_000);
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 11 })).toBe("space-full");
    await limit(5);
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 11 })).toBe("site-full");
  });

  it("lets only one of two reservations in different Spaces take the last room", async () => {
    await limit(1_000);
    const first = await createPhiTestGroupSpace(site);
    const second = await createPhiTestUserSpace(site);
    for (let round = 0; round < 5; round += 1) {
      const outcomes = await Promise.all([
        reserveMediaSpaceQuota({ spaceId: first, bytes: 600 }),
        reserveMediaSpaceQuota({ spaceId: second, bytes: 600 }),
      ]);
      expect(outcomes.sort()).toEqual(["reserved", "site-full"]);
      for (const spaceId of [first, second]) await releaseMediaSpaceReservation({ spaceId, bytes: 600 });
    }
  });

  it("counts every kind of Space, and nothing that is not booked in one", async () => {
    const pool = await requirePhiTestDatabase();
    const group = await createPhiTestGroupSpace(site);
    const user = await createPhiTestUserSpace(site);
    await pool.query(
      `INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
       VALUES ('@pgtest/limit', '@pgtest/limit', '0.1.0', '1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`,
    );
    const addon = await createPhiTestAddonSpace(site, "@pgtest/limit");
    for (const [spaceId, bytes] of [[site.siteSpaceId, 1], [user, 20], [group, 300], [addon, 4_000]] as const) {
      await changeMediaSpaceUsedBytesWithDb(pool, { spaceId, delta: bytes });
    }
    expect(await reserveMediaSpaceQuota({ spaceId: group, bytes: 50 })).toBe("reserved");
    expect(await readSiteMediaUsageWithDb(pool, site.id)).toEqual({
      quotaBytes: null,
      usedBytes: 4_321,
      reservedBytes: 50,
      spaces: {
        site: { usedBytes: 1, reservedBytes: 0 },
        user: { usedBytes: 20, reservedBytes: 0 },
        group: { usedBytes: 300, reservedBytes: 50 },
        addon: { usedBytes: 4_000, reservedBytes: 0 },
      },
    });
    expect(await room()).toBeNull();
    await limit(4_372);
    expect(await reserveMediaSpaceQuota({ spaceId: user, bytes: 2 })).toBe("site-full");
    expect(await reserveMediaSpaceQuota({ spaceId: user, bytes: 1 })).toBe("reserved");
  });

  it("discounts what expired sessions of another Space still hold", async () => {
    await limit(1_000);
    const stale = await createPhiTestGroupSpace(site);
    const other = await createPhiTestUserSpace(site);
    await reserveMediaSpaceQuota({ spaceId: stale, bytes: 800 });
    await createPhiTestUploadSession({ site, spaceId: stale, actorUserId: userId, sizeBytes: 800, expiresInSeconds: -60 });
    expect(await room()).toBe(1_000);
    expect(await reserveMediaSpaceQuota({ spaceId: other, bytes: 900 })).toBe("reserved");
  });

  it("lets a running upload finish when the limit is lowered below use, and takes nothing new until room is made", async () => {
    const pool = await requirePhiTestDatabase();
    const spaceId = await createPhiTestGroupSpace(site);
    await reserveMediaSpaceQuota({ spaceId, bytes: 300 });
    const token = await createPhiTestUploadSession({ site, spaceId, actorUserId: userId, sizeBytes: 300, expiresInSeconds: 600 });
    await limit(100);
    await commitMediaUploadSessionByToken(token);
    expect(await readPhiTestSpaceBytes(spaceId)).toEqual({ used: 300, reserved: 0 });
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 1 })).toBe("site-full");
    await changeMediaSpaceUsedBytesWithDb(pool, { spaceId, delta: -250 });
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 50 })).toBe("reserved");
  });

  it("takes nothing at 0 and is gone with none", async () => {
    const spaceId = await createPhiTestGroupSpace(site);
    await limit(0);
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 1 })).toBe("site-full");
    await limit(null);
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 1 })).toBe("reserved");
  });

  it("frees a User Space's share when the membership goes", async () => {
    const pool = await requirePhiTestDatabase();
    await limit(1_000);
    const spaceId = await createPhiTestUserSpace(site);
    await changeMediaSpaceUsedBytesWithDb(pool, { spaceId, delta: 1_000 });
    expect(await room()).toBe(0);
    await pool.query(
      `DELETE FROM phis.user_site_memberships m USING phis.media_spaces s
        WHERE s.id = $1 AND m.user_id = s.user_id AND m.site_id = s.site_id`,
      [spaceId],
    );
    expect(await room()).toBe(1_000);
  });

  it("reserves past 2^31 bytes", async () => {
    await limit(10_000_000_000);
    const spaceId = await createPhiTestGroupSpace(site);
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 6_000_000_000 })).toBe("reserved");
    expect(await reserveMediaSpaceQuota({ spaceId, bytes: 6_000_000_000 })).toBe("site-full");
  });

  it("is set with the new Site by the CLI and listed for every Site in one read", async () => {
    const pool = await requirePhiTestDatabase();
    const key = `${PHI_TEST_SITE_KEY_PREFIX}medialimit-add-${process.pid}`;
    const created = await createPhiCliSite(pool, {
      key, name: "Limit", hostname: "limit.invalid", publicBaseUrl: "https://limit.invalid", defaultLocale: "en",
      availableLocales: ["en"], supportEmail: "a@limit.invalid", mailHost: "limit.invalid", mediaQuotaBytes: 77,
    });
    const figures = await readSiteMediaFiguresWithDb(pool, null);
    expect(figures.get(created.id)).toEqual({ mediaQuotaBytes: 77, mediaUsedBytes: 0, mediaReservedBytes: 0 });
    expect(figures.get(site.id)).toEqual({ mediaQuotaBytes: null, mediaUsedBytes: 0, mediaReservedBytes: 0 });
    expect([...(await readSiteMediaFiguresWithDb(pool, created.id)).keys()]).toEqual([created.id]);
  });

  it("raises the Admins' notice at 90 % and resolves it when the limit is lifted", async () => {
    const pool = await requirePhiTestDatabase();
    await limit(1_000);
    await changeMediaSpaceUsedBytesWithDb(pool, { spaceId: site.siteSpaceId, delta: 900 });
    await settlePhiMediaSiteLimitNotices();
    const open = [...(await readOpenPhiCoreNoticeCells(PHI_MEDIA_SITE_LIMIT_NOTICE)).values()]
      .find((notice) => notice.siteId === site.id);
    expect(open?.params).toEqual({ percent: "90", limit: "1000 B" });
    await limit(null);
    await settlePhiMediaSiteLimitNotices();
    expect([...(await readOpenPhiCoreNoticeCells(PHI_MEDIA_SITE_LIMIT_NOTICE)).values()].some((notice) => notice.siteId === site.id))
      .toBe(false);
  });
});
