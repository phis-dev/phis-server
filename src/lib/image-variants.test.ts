import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MediaAssetRecord } from "@/db/media";
import { PhiImageAssetVariantKey } from "@/lib/constants/media";

const mocks = vi.hoisted(() => ({
  getImageAssetVariantByAssetIdAndKey: vi.fn(),
  upsertImageAssetVariant: vi.fn(),
  getMediaStorageProfile: vi.fn(),
  getObject: vi.fn(),
  putObject: vi.fn(),
  headObject: vi.fn(),
  deleteObject: vi.fn(),
  Unavailable: class extends Error {
    reason = "disabled";
  },
  createStorage: vi.fn(),
}));

vi.mock("@/db/media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/media")>()),
  getImageAssetVariantByAssetIdAndKey: mocks.getImageAssetVariantByAssetIdAndKey,
  upsertImageAssetVariant: mocks.upsertImageAssetVariant,
}));
vi.mock("@/db/media-spaces", () => ({
  getMediaStorageProfile: mocks.getMediaStorageProfile,
}));
vi.mock("@/lib/media-storage", () => ({
  createPhisMediaStorageServiceForProfile: mocks.createStorage,
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/addons/services", () => ({ PhiServiceProviderUnavailableError: mocks.Unavailable }));

import { ensureImageAssetVariant, PHI_SHARED_VARIANT_RENDER_LIMIT_MS } from "./image-variants";

function asset(overrides: Partial<MediaAssetRecord> = {}): MediaAssetRecord {
  return {
    id: 17,
    siteId: 7,
    spaceId: 2,
    folderId: null,
    createdByUserId: 3,
    ownerUserId: 3,
    updatedByUserId: 3,
    storageProfileId: 5,
    variantVersion: 0,
    storageKey: "sites/example/picture.png",
    originalName: "picture.png",
    contentType: "image/png",
    bytes: 128,
    checksumAlgorithm: null,
    checksumValue: null,
    width: 600,
    height: 400,
    blurDataUrl: null,
    meta: null,
    title: null,
    altText: null,
    lifecycleStatus: 1,
    deliveryPolicy: 1,
    deliveryRevision: 0,
    presentationFlags: 0,
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-24T00:00:00.000Z",
    ...overrides,
  };
}

/** A half-transparent picture smaller than every large variant. */
async function smallTransparentPng() {
  return sharp({ create: { width: 600, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .png()
    .toBuffer();
}

describe("ensureImageAssetVariant", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.createStorage.mockResolvedValue({
      getObject: mocks.getObject,
      putObject: mocks.putObject,
      headObject: mocks.headObject,
      deleteObject: mocks.deleteObject,
    });
    mocks.deleteObject.mockResolvedValue(true);
    mocks.getImageAssetVariantByAssetIdAndKey.mockResolvedValue(null);
    mocks.getMediaStorageProfile.mockResolvedValue({ id: 5 });
    mocks.getObject.mockResolvedValue(await smallTransparentPng());
    mocks.putObject.mockImplementation(async (input: { storageKey: string; body: Buffer; contentType: string }) => ({
      storageKey: input.storageKey,
      byteSize: input.body.byteLength,
      contentType: input.contentType,
      etag: "etag",
      checksum: null,
      lastModifiedAt: "2026-11-24T00:00:00.000Z",
    }));
  });

  it("renders the share variant as a JPEG of exactly 1200 x 630, a smaller original enlarged and laid on white", async () => {
    const result = await ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Share);

    expect(result).toMatchObject({ width: 1200, height: 630, contentType: "image/jpeg", variantName: "share" });
    const stored = mocks.putObject.mock.calls[0]![0] as { storageKey: string; body: Buffer; contentType: string };
    expect(stored.storageKey).toBe("sites/example/picture.png.__variants/11.jpg");
    expect(stored.contentType).toBe("image/jpeg");
    const { data, info } = await sharp(stored.body).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ format: "raw", width: 1200, height: 630, channels: 3 });
    expect([data[0], data[1], data[2]]).toEqual([255, 255, 255]);
    expect(mocks.upsertImageAssetVariant).toHaveBeenCalledWith(expect.objectContaining({
      variantKey: PhiImageAssetVariantKey.Share,
      contentType: "image/jpeg",
      width: 1200,
      height: 630,
    }));
  });

  it("crops the share variant around the focal rectangle and still states its exact box", async () => {
    const result = await ensureImageAssetVariant(
      asset({ meta: { focalRect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } } }),
      PhiImageAssetVariantKey.Share,
    );

    expect(result).toMatchObject({ width: 1200, height: 630 });
  });

  it("keeps every other variant a WebP no larger than its original", async () => {
    const result = await ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero);

    expect(result).toMatchObject({ width: 600, height: 400, contentType: "image/webp" });
    const stored = mocks.putObject.mock.calls[0]![0] as { storageKey: string };
    expect(stored.storageKey).toBe("sites/example/picture.png.__variants/5.webp");
  });

  it("crops on the picture as it is shown where the file stores it turned", async () => {
    // Stored 800 x 400 with orientation 6, shown 400 x 800: red above, blue below.
    const stored = await sharp({ create: { width: 800, height: 400, channels: 3, background: "#0000ff" } })
      .composite([{ input: { create: { width: 400, height: 400, channels: 3, background: "#ff0000" } }, left: 0, top: 0 }])
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    mocks.getObject.mockResolvedValue(stored);
    await ensureImageAssetVariant(
      asset({ meta: { focalRect: { x: 0.4, y: 0.1, width: 0.2, height: 0.1 } } }),
      PhiImageAssetVariantKey.Share,
    );
    const put = mocks.putObject.mock.calls[0]![0] as { body: Buffer };
    const { data, info } = await sharp(put.body).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 1200, height: 630 });
    expect(data[0]).toBeGreaterThan(200);
    expect(data[2]).toBeLessThan(60);
  });

  it("does not serve a crop made for another focal rectangle, and removes its object", async () => {
    mocks.getImageAssetVariantByAssetIdAndKey.mockResolvedValue({
      variantKey: PhiImageAssetVariantKey.Share, storageProfileId: 5, width: 1200, height: 630,
      storageKey: "sites/example/picture.png.__variants/11.jpg",
    });
    await ensureImageAssetVariant(asset({ meta: { focalRect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } } }), PhiImageAssetVariantKey.Share);

    const put = mocks.putObject.mock.calls[0]![0] as { storageKey: string };
    expect(put.storageKey).toMatch(/__variants\/11\.[0-9a-f]{12}\.jpg$/u);
    expect(mocks.headObject).not.toHaveBeenCalled();
    expect(mocks.deleteObject).toHaveBeenCalledWith("sites/example/picture.png.__variants/11.jpg");
  });

  it("renders once for requests that arrive together, and again after that render has ended", async () => {
    const results = await Promise.all([1, 2, 3].map(() => ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero)));

    expect(mocks.putObject).toHaveBeenCalledTimes(1);
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
    await ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero);
    expect(mocks.putObject).toHaveBeenCalledTimes(2);
  });

  it("does not join a render for another focal rectangle", async () => {
    await Promise.all([
      ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Share),
      ensureImageAssetVariant(asset({ meta: { focalRect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } } }), PhiImageAssetVariantKey.Share),
    ]);

    expect(mocks.putObject).toHaveBeenCalledTimes(2);
  });

  it("stops sharing a render that does not settle after the limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const started = new Promise<void>((reached) => {
        mocks.getObject.mockImplementationOnce(() => {
          reached();
          return new Promise(() => {});
        });
      });
      void ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero);
      void ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero);
      await started;
      expect(mocks.getObject).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PHI_SHARED_VARIANT_RENDER_LIMIT_MS);
      await expect(ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero)).resolves.toMatchObject({ width: 600 });
      expect(mocks.getObject).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives every joined request the failure and leaves the next one free to render", async () => {
    const failure = new Error("write failed");
    mocks.putObject.mockRejectedValueOnce(failure);
    const results = await Promise.allSettled([1, 2].map(() => ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero)));

    expect(results).toEqual([{ status: "rejected", reason: failure }, { status: "rejected", reason: failure }]);
    expect(mocks.putObject).toHaveBeenCalledTimes(1);
    await expect(ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero)).resolves.toMatchObject({ width: 600 });
  });

  it("gives every joined request a storage refusal it can send", async () => {
    mocks.createStorage.mockRejectedValue(new mocks.Unavailable());
    const results = await Promise.allSettled([1, 2].map(() => ensureImageAssetVariant(asset(), PhiImageAssetVariantKey.Hero)));

    for (const result of results) {
      const { refusal } = (result as PromiseRejectedResult).reason as { refusal: Response };
      expect(refusal.status).toBe(503);
      await expect(refusal.json()).resolves.toMatchObject({ error: "storage_provider_unavailable" });
    }
    expect(mocks.createStorage).toHaveBeenCalledTimes(1);
  });
});
