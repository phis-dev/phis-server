import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ stream: vi.fn(), range: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/db/media", () => ({
  getMediaAssetBySiteAndId: async () => ({
    id: 9, siteId: 1, storageProfileId: 2, storageKey: "k", originalName: "a.mp4",
    contentType: "video/mp4", deliveryPolicy: 0, deliveryRevision: 1,
  }),
}));
vi.mock("@/db/media-spaces", () => ({
  getMediaStorageProfile: async () => ({ id: 2 }),
}));
vi.mock("@/lib/media-delivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/media-delivery")>()),
  canDeliverMediaAsset: async () => true,
  mediaDeliveryCacheControl: () => "public, max-age=0, must-revalidate",
}));
vi.mock("@/db/user-sessions", () => ({ getSessionFromRequest: vi.fn() }));
vi.mock("@/lib/site-context", () => ({ resolveSiteFromHeaders: async () => ({ id: 1, key: "s" }) }));
vi.mock("@/lib/media-storage-route", () => ({
  openPhisMediaStorageForRoute: async () => ({
    storage: {
      headObject: async () => ({ etag: "abc", byteSize: 10, lastModifiedAt: 0, contentType: "video/mp4" }),
      getObjectStream: mocks.stream,
      getObjectRangeStream: mocks.range,
    },
  }),
}));

import { GET } from "./route";

describe("content delivery", () => {
  it("answers a matching ETag with 304 without reading the object, also for a range", async () => {
    const response = await GET(
      new NextRequest("https://site.test/api/site/media/9/content", {
        headers: { "if-none-match": '"abc"', range: "bytes=0-1" },
      }),
      { params: Promise.resolve({ id: "9" }) },
    );
    expect(response.status).toBe(304);
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.range).not.toHaveBeenCalled();
  });
});
