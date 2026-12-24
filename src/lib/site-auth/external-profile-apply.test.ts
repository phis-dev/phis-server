import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProfile: vi.fn(),
  upsertProfile: vi.fn(),
  getAvatar: vi.fn(),
  resolveSpace: vi.fn(),
  log: vi.fn(),
}));

vi.mock("@/db/media", () => ({ getMediaAssetBySiteAndChecksum: vi.fn(), updateMediaAsset: vi.fn() }));
vi.mock("@/db/media-spaces", () => ({
  getMediaStorageProfile: vi.fn(),
  PhiMediaDeliveryPolicy: { Public: 1 },
  PhiMediaLifecycleStatus: { Ready: 1 },
  resolveAuthorizedMediaSpace: mocks.resolveSpace,
}));
vi.mock("@/db/user-profiles", () => ({
  getUserProfileByUserId: mocks.getProfile,
  upsertUserProfile: mocks.upsertProfile,
}));
vi.mock("@/db/user-site-avatars", () => ({ getUserSiteAvatar: mocks.getAvatar, setUserSiteAvatar: vi.fn() }));
vi.mock("@/lib/db", () => ({ withTransaction: vi.fn() }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: mocks.log }));
vi.mock("@/lib/media-content-check", () => ({ inspectPhiMediaObject: vi.fn() }));
vi.mock("@/lib/outbound-fetch", () => ({ fetchPhisOutbound: vi.fn() }));
vi.mock("@/lib/site-media-write", () => ({ openSiteMediaWriteStorage: vi.fn(), putSiteMediaObject: vi.fn(), recordSiteMediaAsset: vi.fn() }));

import {
  adoptExternalNames,
  adoptExternalPicture,
  adoptExternalProfile,
  type PictureDeps,
} from "./external-profile-apply";

const site = { id: 1, key: "s" };
const profile = {
  firstName: null, lastName: null, displayName: null,
  pictureUrl: "https://lh3.googleusercontent.com/a/x", graphAccessToken: null,
};
const space = { ok: true as const, space: { id: 9 }, config: { maxObjectBytes: 10_000_000 } };

function deps(overrides: Partial<PictureDeps> = {}): PictureDeps {
  return {
    resolveSpace: vi.fn().mockResolvedValue(space),
    getAvatar: vi.fn().mockResolvedValue(null),
    download: vi.fn().mockResolvedValue({ body: Buffer.from("x"), contentType: "image/png" }),
    store: vi.fn().mockResolvedValue({ assetId: 5 }),
    ...overrides,
  } as unknown as PictureDeps;
}

beforeEach(() => vi.clearAllMocks());

describe("the picture gate", () => {
  it("fetches nothing where the Site has no User Space availability", async () => {
    const d = deps({ resolveSpace: vi.fn().mockResolvedValue({ ok: false, reason: "space_kind_unavailable" }) });
    expect(await adoptExternalPicture({ site, userId: 3, providerKey: "google", profile }, d)).toBe("avatar_unavailable");
    expect(d.download).not.toHaveBeenCalled();
  });

  it("fetches nothing where the person already has an avatar here", async () => {
    const d = deps({ getAvatar: vi.fn().mockResolvedValue({ assetId: 1 }) });
    expect(await adoptExternalPicture({ site, userId: 3, providerKey: "google", profile }, d)).toBe("has_avatar");
    expect(d.download).not.toHaveBeenCalled();
  });

  it("fetches nothing where the provider named no picture", async () => {
    const d = deps();
    expect(await adoptExternalPicture({ site, userId: 3, providerKey: "github", profile: { ...profile, pictureUrl: null } }, d)).toBe("no_picture");
    expect(d.resolveSpace).not.toHaveBeenCalled();
  });

  it("stores the downloaded picture when the gate is open", async () => {
    const d = deps();
    expect(await adoptExternalPicture({ site, userId: 3, providerKey: "google", profile }, d)).toBe("adopted");
    expect(d.store).toHaveBeenCalledOnce();
  });

  it("does not store a picture the store refuses", async () => {
    const d = deps({ store: vi.fn().mockResolvedValue({ refused: "not_a_raster_image" }) });
    expect(await adoptExternalPicture({ site, userId: 3, providerKey: "google", profile }, d)).toBe("refused");
  });
});

describe("names", () => {
  it("writes only the empty fields and keeps the company", async () => {
    mocks.getProfile.mockResolvedValue({ userId: 3, firstName: "Own", lastName: "", displayName: null, companyName: "Acme" });
    await adoptExternalNames({ userId: 3, profile: { firstName: "Ada", lastName: "Lovelace", displayName: null } });
    expect(mocks.upsertProfile).toHaveBeenCalledWith({ userId: 3, firstName: "Own", lastName: "Lovelace", companyName: "Acme" });
  });

  it("writes nothing where every field is filled", async () => {
    mocks.getProfile.mockResolvedValue({ userId: 3, firstName: "A", lastName: "B", displayName: "C", companyName: null });
    expect(await adoptExternalNames({ userId: 3, profile: { firstName: "X", lastName: "Y", displayName: "Z" } })).toBe(false);
    expect(mocks.upsertProfile).not.toHaveBeenCalled();
  });
});

describe("a failing profile step", () => {
  it("is logged and never thrown, so the login stands", async () => {
    mocks.getProfile.mockRejectedValue(new Error("db down"));
    mocks.resolveSpace.mockRejectedValue(new Error("db down"));
    await expect(adoptExternalProfile({
      site, userId: 3, providerKey: "google", profile: { ...profile, firstName: "Ada" },
    })).resolves.toBeUndefined();
    expect(mocks.log).toHaveBeenCalledWith("warn", "auth.provider.profile_failed", expect.anything());
  });
});
