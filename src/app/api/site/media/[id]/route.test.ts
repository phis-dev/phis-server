import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import type { MediaAssetRecord } from "@/db/media";

const mocks = vi.hoisted(() => ({
  mediaContext: vi.fn(),
  update: vi.fn(),
  getAsset: vi.fn(),
  references: vi.fn(),
  remove: vi.fn(),
}));

// The route is guarded per Asset now: Site Media authority still passes, and so does an Author acting
// on what they own. Which of the two it was is settled inside the guard, so the test stands in for the
// answer rather than for either path.
vi.mock("@/lib/guards/site-media-api", () => ({
  requireMediaAssetContext: mocks.mediaContext,
}));
vi.mock("@/db/media", () => ({
  getMediaAssetBySiteAndId: mocks.getAsset,
  hasLockedMediaFolder: vi.fn(async () => false),
  pruneEmptyMediaFolderBranch: vi.fn(),
}));
vi.mock("@/db/site-config", () => ({ clearSiteConfigCache: vi.fn() }));
vi.mock("@/db/user-sessions", () => ({ getSessionFromRequest: vi.fn() }));
vi.mock("@/lib/media-delete-guard", () => ({ collectMediaAssetDeleteReferences: mocks.references }));
vi.mock("@/lib/media-asset-delete", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/media-asset-delete")>()),
  deleteStoredPhiMediaAsset: mocks.remove,
}));
vi.mock("@/lib/media-storage", () => ({ PhisMediaStorageService: vi.fn() }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/media-asset-update", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/media-asset-update")>()),
  updateSiteMediaAsset: mocks.update,
}));

import { MediaAssetUpdateError } from "@/lib/media-asset-update";
import { DELETE, PATCH } from "./route";

function asset(): MediaAssetRecord {
  return {
    id: 17,
    siteId: 7,
    spaceId: 2,
    folderId: null,
    createdByUserId: 3,
    ownerUserId: 3,
    updatedByUserId: 3,
    storageProfileId: 5,
    variantVersion: 2,
    storageKey: "sites/example/image.jpg",
    originalName: "image.jpg",
    contentType: "image/jpeg",
    bytes: 128,
    checksumAlgorithm: null,
    checksumValue: null,
    width: 1200,
    height: 800,
    blurDataUrl: null,
    meta: null,
    title: "Updated",
    altText: null,
    lifecycleStatus: 2,
    deliveryPolicy: 1,
    deliveryRevision: 1,
    presentationFlags: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mediaContext.mockResolvedValue({
    site: { id: 7, key: "example" },
    session: { id: 1, userId: 3 },
    error: null,
  });
  mocks.update.mockResolvedValue(asset());
  mocks.getAsset.mockResolvedValue(asset());
  mocks.references.mockResolvedValue([]);
  mocks.remove.mockResolvedValue(true);
});

describe("PATCH /api/site/media/:id", () => {
  it("keeps the existing route contract while delegating update behavior", async () => {
    const request = new NextRequest("https://server.test/api/site/media/17", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Updated" }),
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ id: "17" }),
    });

    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith({
      siteId: 7,
      assetId: 17,
      payload: { title: "Updated" },
    });
    expect(await response.json()).toEqual(expect.objectContaining({
      asset: expect.objectContaining({ id: 17, kind: "image" }),
    }));
  });

  it("preserves shared domain validation status codes", async () => {
    mocks.update.mockRejectedValueOnce(new MediaAssetUpdateError("Invalid meta value.", 400));
    const request = new NextRequest("https://server.test/api/site/media/17", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ meta: "invalid" }),
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ id: "17" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid meta value." });
  });
});

describe("DELETE /api/site/media/:id", () => {
  const remove = () => DELETE(
    new NextRequest("https://server.test/api/site/media/17", { method: "DELETE" }),
    { params: Promise.resolve({ id: "17" }) },
  );

  it("names an installed Module package and key with a remedy when refusing deletion", async () => {
    mocks.references.mockResolvedValue([{ scope: "module", module: { packageName: "@acme/pictures", key: "icon" } }]);
    const response = await remove();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "media_asset_in_use", message: expect.stringMatching(/@acme\/pictures.*key=icon.*rebind.*remove the package/) });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("refuses an Asset a product wears like any other reference, naming the product", async () => {
    mocks.references.mockResolvedValue([{ scope: "product", fieldPath: "@phis/shop:cover-shop", areaMask: null, pagePath: null, regionKey: null, widgetType: null, widgetId: null, layoutNodeId: null, contentId: null, contentSlug: null }]);
    const response = await remove();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "media_asset_in_use",
      message: "Media asset is still referenced by: product=@phis/shop:cover-shop.",
      references: [expect.objectContaining({ scope: "product" })],
    });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("refuses an Asset a row of an Add-on names, naming the Add-on, the row and the column", async () => {
    const addon = { addonId: "@phis/shop", packageName: "@phis/shop", table: "offerings", column: "cover_asset_id", rowId: "12" };
    mocks.references.mockResolvedValue([{ scope: "addon", fieldPath: "offerings.cover_asset_id", areaMask: null, pagePath: null, regionKey: null, widgetType: null, widgetId: null, layoutNodeId: null, contentId: null, contentSlug: null, addon }]);
    const response = await remove();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "media_asset_in_use",
      message: "Media asset is still referenced by: addon=@phis/shop, row=offerings#12 (cover_asset_id).",
      references: [expect.objectContaining({ scope: "addon", addon })],
    });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("deletes an Asset nothing names", async () => {
    const response = await remove();
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.remove).toHaveBeenCalled();
  });
});
