import { beforeEach, describe, expect, it, vi } from "vitest";

import { PhisMediaStorageProbeFlag } from "@phis/contracts/addon";

const mocks = vi.hoisted(() => ({ probe: vi.fn(), createDownloadUrl: vi.fn() }));

vi.mock("@/lib/media-storage-profile-probe", () => ({ ensurePhiMediaStorageProfileProbe: mocks.probe }));
vi.mock("@/lib/media-storage", () => ({
  createPhisMediaStorageServiceForProfile: async () => ({ createDownloadUrl: mocks.createDownloadUrl }),
}));

import { createPhisSignedDownload, readPhisSignedDownloadOptions } from "./signed-download.ts";

const profile = { id: 3, siteId: 7, key: "s3", providerId: "@phis/storage-s3" as never, config: {}, secretReference: null, flags: 0 };

describe("signed download addresses", () => {
  beforeEach(() => {
    mocks.probe.mockReset();
    mocks.createDownloadUrl.mockReset().mockResolvedValue({ url: "https://bucket.example/x?X-Amz-Signature=s", expiresAt: "2026-12-06T10:10:00.000Z" });
  });

  it("reads the ask within its bounds, attachment by default, and a file name a header can carry", () => {
    expect(readPhisSignedDownloadOptions({ expiresInSeconds: 60 })).toEqual({ expiresInSeconds: 60, disposition: "attachment", filename: null });
    expect(readPhisSignedDownloadOptions({ expiresInSeconds: 3600, disposition: "inline", filename: "PhiVision 1.2.dmg" }))
      .toEqual({ expiresInSeconds: 3600, disposition: "inline", filename: "PhiVision 1.2.dmg" });
    for (const seconds of [59, 3601, 1.5, "300", undefined]) expect(readPhisSignedDownloadOptions({ expiresInSeconds: seconds })).toMatch(/expiresInSeconds/u);
    for (const filename of ["", "a/b.dmg", "a\"b", "x\nSet-Cookie: y", "x".repeat(256)]) {
      expect(readPhisSignedDownloadOptions({ expiresInSeconds: 60, filename })).toMatch(/filename/u);
    }
    expect(readPhisSignedDownloadOptions(null)).toMatch(/options/u);
  });

  it("asks the Provider only where the Profile's probe set PresignedGet, and answers null elsewhere", async () => {
    const request = { expiresInSeconds: 600, disposition: "attachment" as const, filename: null };
    mocks.probe.mockResolvedValue({ flags: PhisMediaStorageProbeFlag.Writable, verifiedAlgorithms: [], findings: [] });
    expect(await createPhisSignedDownload({ profile, siteKey: "site", storageKey: "k", contentType: "application/zip", fileName: "a.zip", request })).toBeNull();
    mocks.probe.mockResolvedValue(null);
    expect(await createPhisSignedDownload({ profile, siteKey: "site", storageKey: "k", contentType: "application/zip", fileName: "a.zip", request })).toBeNull();
    expect(mocks.createDownloadUrl).not.toHaveBeenCalled();

    mocks.probe.mockResolvedValue({ flags: PhisMediaStorageProbeFlag.Writable | PhisMediaStorageProbeFlag.PresignedGet, verifiedAlgorithms: [], findings: [] });
    const before = Date.now();
    const signed = await createPhisSignedDownload({ profile, siteKey: "site", storageKey: "k", contentType: "application/zip", fileName: "a.zip", request });
    expect(signed).toEqual({ url: "https://bucket.example/x?X-Amz-Signature=s", expiresAt: "2026-12-06T10:10:00.000Z" });
    const asked = mocks.createDownloadUrl.mock.calls[0]![0];
    expect(asked).toMatchObject({ storageKey: "k", contentType: "application/zip", disposition: "attachment", fileName: "a.zip" });
    expect(Date.parse(asked.expiresAt) - before).toBeGreaterThanOrEqual(599_000);
    await createPhisSignedDownload({ profile, siteKey: "site", storageKey: "k", contentType: "application/zip", fileName: "a.zip",
      request: { ...request, disposition: "inline", filename: "Named.zip" } });
    expect(mocks.createDownloadUrl.mock.calls[1]![0]).toMatchObject({ disposition: "inline", fileName: "Named.zip" });
  });
});
