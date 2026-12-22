import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  claim: vi.fn(),
  release: vi.fn(),
  abort: vi.fn(),
  complete: vi.fn(),
  head: vi.fn(),
}));

vi.mock("@/db/media", () => ({
  abortMediaUploadSessionByToken: mocks.abort,
  claimMediaUploadSessionForFinalize: mocks.claim,
  createMediaAssetFromUploadSession: vi.fn(),
  getMediaAssetBySiteAndChecksum: vi.fn(),
  getMediaUploadSessionByToken: mocks.session,
  releaseMediaUploadSessionFinalizeClaim: mocks.release,
}));
vi.mock("@/db/media-spaces", () => ({
  ensureSiteMediaConfig: vi.fn(),
  getMediaSpaceById: vi.fn(),
  getMediaStorageProfile: async () => ({ id: 1 }),
  PhiMediaLifecycleStatus: { Ready: 1 },
}));
vi.mock("@/db/site-config", () => ({ clearSiteConfigCache: vi.fn() }));
vi.mock("@/lib/media-response", () => ({ serializeMediaAssetForDetail: () => ({}) }));
vi.mock("@/lib/media-content-check", () => ({}));
vi.mock("@/lib/media-storage-route", () => ({
  openPhisMediaStorageForRoute: async () => ({
    storage: { completeUpload: mocks.complete, readObjectHead: mocks.head },
  }),
}));
vi.mock("@/lib/guards/site-media-api", () => ({
  requireMediaSpaceWriteContext: async () => ({ site: { id: 1, key: "s" }, session: { userId: 3 }, error: null }),
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn(), normalizeLogThrowable: (value: unknown) => value }));

import { PhiMediaUploadPlanKind, PhiMediaUploadSessionStatus } from "@/lib/media-upload-sessions";
import { POST } from "./route";

const finalize = () => POST(
  new NextRequest("https://server.test/api/site/media/uploads/t/finalize", { method: "POST" }),
  { params: { token: "t" } },
);

function session(status: number) {
  return {
    siteId: 1, spaceId: 2, actorUserId: 3, status, sizeBytes: 10, storageProfileId: 1,
    uploadPlanKind: PhiMediaUploadPlanKind.ProxyStream, stagingStorageKey: "k",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.release.mockResolvedValue(undefined);
  mocks.claim.mockResolvedValue(true);
});

describe("POST /api/site/media/uploads/{token}/finalize", () => {
  it("touches nothing while another finalize holds the session", async () => {
    mocks.session.mockResolvedValue(session(PhiMediaUploadSessionStatus.Finalizing));
    expect((await finalize()).status).toBe(409);
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.abort).not.toHaveBeenCalled();
  });

  it("asks the storage only after it has taken the session", async () => {
    mocks.session.mockResolvedValue(session(PhiMediaUploadSessionStatus.Uploaded));
    mocks.claim.mockResolvedValue(false);
    expect((await finalize()).status).toBe(409);
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.abort).not.toHaveBeenCalled();
  });

  it("tears the session down as its holder", async () => {
    mocks.session.mockResolvedValue(session(PhiMediaUploadSessionStatus.Uploaded));
    mocks.complete.mockResolvedValue(null);
    expect((await finalize()).status).toBe(404);
    expect(mocks.abort).toHaveBeenCalledWith("t", { claimed: true });
  });

  it("gives the claim back when a read fails, so the upload can be finalized again", async () => {
    mocks.session.mockResolvedValue(session(PhiMediaUploadSessionStatus.Uploaded));
    mocks.complete.mockResolvedValue({ byteSize: 10 });
    mocks.head.mockRejectedValue(new Error("storage down"));
    await expect(finalize()).rejects.toThrow("storage down");
    expect(mocks.release).toHaveBeenCalledWith("t", PhiMediaUploadSessionStatus.Uploaded);
    expect(mocks.abort).not.toHaveBeenCalled();
  });
});
