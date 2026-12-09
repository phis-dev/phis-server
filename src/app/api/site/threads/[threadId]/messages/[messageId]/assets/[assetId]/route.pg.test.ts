import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PhisSiteThreadKindFlag, PhisThreadKind } from "@phis/contracts/threads";
import { PhiImageAssetVariantKey } from "@phis/contracts/media";

import {
  addPhiTestGroupMember,
  closePhiTestPool,
  createPhiTestGroup,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  setPhiTestMediaConfig,
  type PhiTestSite,
} from "../../../../../../../../../../test/pg/harness";

const state = vi.hoisted(() => ({ site: null as unknown, actor: 0 }));
vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteAuthenticatedApiContext: async () => ({
    context: { site: state.site, session: { userId: state.actor } },
    error: null,
  }),
}));
// The bytes are the storage's and the rendition is the image pipeline's, both tested where they live;
// what is under test is who is admitted and which of the two is answered.
vi.mock("@/lib/media-storage-route", () => ({
  openPhisMediaStorageForRoute: async () => ({
    refusal: null,
    storage: {
      headObject: async () => ({ contentType: "image/png", byteSize: 8 }),
      getObjectStream: async () => new Response("original!").body,
    },
  }),
}));
vi.mock("@/lib/image-variants", () => ({
  ensureImageAssetVariant: async (asset: { contentType: string }) =>
    asset.contentType.startsWith("image/")
      ? {
          storageKey: "v",
          contentType: "image/webp",
          head: { contentType: "image/webp", byteSize: 5 },
          storage: { getObjectStream: async () => new Response("thumb").body },
        }
      : null,
}));

import { PhiSiteGroupFlags } from "@/lib/constants/site-groups";
import { createThread, getThreadDetail } from "@/db/threads";
import { GET } from "./route";

const configured = process.env.PHIS_PG_TEST === "1";

describe.skipIf(!configured)("thread attachment route, variants", () => {
  let site: PhiTestSite;
  let author: number;
  let stranger: number;
  let threadId: number;
  let messageId: number;
  let image: number;
  let text: number;

  async function upload(name: string, contentType: string) {
    const pool = await requirePhiTestDatabase();
    const space = await pool.query<{ id: number }>(
      `INSERT INTO phis.media_spaces (site_id, kind, user_id, default_storage_profile_id)
       VALUES ($1, 2, $2, $3) ON CONFLICT DO NOTHING RETURNING id`,
      [site.id, author, site.storageProfileId],
    );
    const spaceId = space.rows[0]?.id ?? (await pool.query<{ id: number }>(
      `SELECT id FROM phis.media_spaces WHERE site_id = $1 AND kind = 2 AND user_id = $2`,
      [site.id, author],
    )).rows[0]!.id;
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.media_assets
         (site_id, space_id, storage_profile_id, storage_key, original_name, content_type,
          bytes, lifecycle_status, delivery_policy, owner_user_id, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, 8, 2, 1, $7, $7) RETURNING id`,
      [site.id, spaceId, site.storageProfileId, `k/${name}`, name, contentType, author],
    );
    return rows[0]!.id;
  }

  function get(actor: number, assetId: number, query = "") {
    state.actor = actor;
    return GET(
      new NextRequest(`https://server.test/api/site/threads/${threadId}/messages/${messageId}/assets/${assetId}${query}`),
      { params: Promise.resolve({ threadId: String(threadId), messageId: String(messageId), assetId: String(assetId) }) },
    );
  }

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("thread-asset-route");
    state.site = site;
    await pool.query(
      `INSERT INTO phis.site_thread_config (site_id, flags) VALUES ($1, $2)
       ON CONFLICT (site_id) DO UPDATE SET flags = EXCLUDED.flags`,
      [site.id, PhisSiteThreadKindFlag.Support | PhisSiteThreadKindFlag.Group],
    );
    await setPhiTestMediaConfig(site, {});
    author = await createPhiTestUser(site);
    stranger = await createPhiTestUser(site);
    const groupId = await createPhiTestGroup(site, "pgtest-asset-route");
    await addPhiTestGroupMember({ site, groupId, userId: author, membershipFlags: 3 });
    await pool.query(`UPDATE phis.site_groups SET flags = $2 WHERE id = $1`, [groupId, PhiSiteGroupFlags.Threads]);
    image = await upload("shot.png", "image/png");
    text = await upload("log.txt", "text/plain");
    const thread = await createThread({
      siteId: site.id,
      kind: PhisThreadKind.Group,
      subject: "Pictures",
      message: "Look.",
      participantUserIds: [author],
      participantGroupIds: [groupId],
      createdByUserId: author,
      assetIds: [image, text],
    });
    threadId = thread.thread.id;
    messageId = (await getThreadDetail(site.id, { kind: "user", userId: author }, threadId))!.messages[0]!.id;
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("answers a participant the rendition, inline and private", async () => {
    const response = await get(author, image, `?variant=${PhiImageAssetVariantKey.Thumbnail}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("content-disposition")).toBe("inline");
    expect(response.headers.get("cache-control")).toMatch(/^private/);
    expect(await response.text()).toBe("thumb");
  });

  it("answers the original without the parameter", async () => {
    const response = await get(author, image);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(await response.text()).toBe("original!");
  });

  it("keeps a non-participant out, variant or not", async () => {
    expect((await get(stranger, image, "?variant=0")).status).toBe(404);
    expect((await get(stranger, image)).status).toBe(404);
  });

  it("refuses an unknown key with 400", async () => {
    expect((await get(author, image, "?variant=99")).status).toBe(400);
    expect((await get(author, image, "?variant=big")).status).toBe(400);
  });

  it("falls back to the original for a file that is no image", async () => {
    const response = await get(author, text, "?variant=0");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
  });
});
