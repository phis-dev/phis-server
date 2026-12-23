import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, type NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  resolution: vi.fn(),
  authorized: vi.fn(),
  create: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/guards/site-admin-api", () => ({
  resolveSiteRoleApiContext: mocks.resolution,
  PHI_SITE_MEDIA_API_POLICY: {},
}));
vi.mock("@/db/media", () => ({
  createMediaFolder: mocks.create,
  hasLockedMediaFolder: vi.fn(async () => false),
  listMediaFolders: vi.fn(),
  getMediaAssetBySiteAndId: vi.fn(),
}));
vi.mock("@/db/media-spaces", () => ({
  getMediaSpaceById: vi.fn(),
  resolveAuthorizedMediaSpace: mocks.authorized,
  PhisMediaSpaceKind: { Site: 1, User: 2, Group: 3, Addon: 4 },
}));
vi.mock("@/db/site-groups", () => ({ readEffectiveGroupMembershipFlags: vi.fn() }));
vi.mock("@/db/site-config", () => ({ clearSiteConfigCache: vi.fn() }));
vi.mock("@/lib/media-response", () => ({
  nextMediaRouteFailure: vi.fn(),
  nextMediaSpaceError: () => NextResponse.json({ error: "space_forbidden" }, { status: 403 }),
  serializeMediaSpace: vi.fn(),
}));

import { POST } from "./route";

function post(spaceId: string, flags?: string) {
  const body = new FormData();
  body.set("name", "Receipts");
  if (flags) body.set("flags", flags);
  return POST({
    nextUrl: { searchParams: new URLSearchParams({ spaceId }) },
    formData: async () => body,
  } as unknown as NextRequest);
}

/** Signed in and enabled, without Media authority. */
beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolution.mockResolvedValue({
    context: { site: { id: 1, key: "s" }, session: { userId: 42 } },
    error: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    refusedByPolicy: true,
  });
  mocks.create.mockResolvedValue({ id: 8 });
});

describe("creating a Folder without a Media role", () => {
  it.each([
    ["their own User Space", "user", { id: 9, kind: 2 }],
    ["a group's Space they write into", "group:7", { id: 5, kind: 3 }],
  ])("passes in %s", async (_name, spaceId, space) => {
    mocks.authorized.mockResolvedValue({ ok: true, space, config: {} });
    const response = await post(spaceId);
    expect(response.status).toBe(200);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ spaceId: space.id, createdByUserId: 42 }));
    expect(mocks.authorized).toHaveBeenCalledTimes(1);
    expect(mocks.authorized).toHaveBeenCalledWith(expect.objectContaining({ intent: "write" }));
  });

  it("is refused a locked Folder, which they could not unlock", async () => {
    mocks.authorized.mockResolvedValue({ ok: true, space: { id: 9, kind: 2 }, config: {} });
    expect((await post("user", "4")).status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([
    ["a Space that refuses their write", "group:7", { ok: false, reason: "space_forbidden" }],
    ["the Site Space", "1", { ok: true, space: { id: 1, kind: 1 }, config: {} }],
  ])("is refused in %s", async (_name, spaceId, resolution) => {
    mocks.authorized.mockResolvedValue(resolution);
    expect((await post(spaceId)).status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
