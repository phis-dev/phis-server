import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, type NextRequest } from "next/server";

/** Renaming and deleting a Folder as someone who holds no Media role: the Space's write rule decides. */

const mocks = vi.hoisted(() => ({
  resolution: vi.fn(),
  authorized: vi.fn(),
  folder: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  otherCreator: vi.fn(),
  membership: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/guards/site-admin-api", () => ({
  resolveSiteRoleApiContext: mocks.resolution,
  PHI_SITE_MEDIA_API_POLICY: {},
}));
vi.mock("@/db/media", () => ({
  getMediaFolderBySiteAndId: mocks.folder,
  hasLockedMediaFolder: async () => false,
  hasLockedMediaFolderInBranch: async () => false,
  updateMediaFolder: mocks.update,
  deleteMediaFolderBySite: mocks.remove,
  getMediaAssetBySiteAndId: vi.fn(),
  hasMediaFolderOfOtherCreator: mocks.otherCreator,
  listMediaFolderDescendantIds: async () => [5, 6],
}));
vi.mock("@/db/media-spaces", () => ({
  getMediaSpaceById: vi.fn(),
  resolveAuthorizedMediaSpace: mocks.authorized,
  PhisMediaSpaceKind: { Site: 1, User: 2, Group: 3, Addon: 4 },
}));
vi.mock("@/db/site-groups", () => ({ readEffectiveGroupMembershipFlags: mocks.membership }));
vi.mock("@/db/site-config", () => ({ clearSiteConfigCache: vi.fn() }));
vi.mock("@/lib/site-module-media-delete-guard", () => ({
  collectInstalledModuleMediaFolderReferences: async () => [],
}));
vi.mock("@/lib/media-response", () => ({
  nextMediaRouteFailure: vi.fn(),
  nextMediaSpaceError: () => NextResponse.json({ error: "space_forbidden" }, { status: 403 }),
}));

import { PhiGroupMembershipFlags } from "@/lib/constants/site-groups";

import { DELETE, PATCH } from "./route";

const context = { params: Promise.resolve({ id: "5" }) };
function request(body?: Record<string, unknown>) {
  return {
    nextUrl: { searchParams: new URLSearchParams({ spaceId: "group:7" }) },
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Headers({ "content-type": "application/json" }),
  } as unknown as NextRequest;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolution.mockResolvedValue({
    context: { site: { id: 1, key: "s" }, session: { userId: 42 } },
    error: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    refusedByPolicy: true,
  });
  mocks.authorized.mockResolvedValue({ ok: true, space: { id: 3, kind: 3, groupId: 7 }, config: {} });
  mocks.otherCreator.mockResolvedValue(false);
  mocks.membership.mockResolvedValue(PhiGroupMembershipFlags.Member | PhiGroupMembershipFlags.Author);
  mocks.folder.mockResolvedValue({ id: 5, parentId: null, flags: 0 });
  mocks.update.mockResolvedValue({ id: 5 });
  mocks.remove.mockResolvedValue(true);
});

describe("Folder rename and delete without a Media role", () => {
  it("passes for whoever may write into the Space", async () => {
    expect((await PATCH(request({ name: "Invoices" }), context)).status).toBe(200);
    expect((await DELETE(request(), context)).status).toBe(200);
    expect(mocks.remove).toHaveBeenCalledWith(1, 3, 5);
    expect(mocks.authorized).toHaveBeenCalledWith(expect.objectContaining({ intent: "write" }));
  });

  it.each([
    ["a Space that refuses their write", { ok: false, reason: "space_forbidden" }],
    ["the Site Space", { ok: true, space: { id: 1, kind: 1 }, config: {} }],
  ])("is refused in %s", async (_name, resolution) => {
    mocks.authorized.mockResolvedValue(resolution);
    expect((await PATCH(request({ name: "Invoices" }), context)).status).toBe(403);
    expect((await DELETE(request(), context)).status).toBe(403);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each([
    ["locking", 0, 4],
    ["unlocking", 4, 0],
  ])("does not include %s", async (_name, held, asked) => {
    mocks.folder.mockResolvedValue({ id: 5, parentId: null, flags: held });
    expect((await PATCH(request({ flags: asked }), context)).status).toBe(403);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe("a group Folder somebody else made", () => {
  beforeEach(() => mocks.otherCreator.mockResolvedValue(true));

  it("is refused to an Author, and the whole branch is asked about before a delete", async () => {
    expect((await PATCH(request({ name: "Invoices" }), context)).status).toBe(403);
    expect((await DELETE(request(), context)).status).toBe(403);
    expect(mocks.otherCreator).toHaveBeenNthCalledWith(1, 1, 3, [5], 42);
    expect(mocks.otherCreator).toHaveBeenNthCalledWith(2, 1, 3, [5, 6], 42);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("is renamed and deleted by an Editor", async () => {
    mocks.membership.mockResolvedValue(PhiGroupMembershipFlags.Member | PhiGroupMembershipFlags.Editor);
    expect((await PATCH(request({ name: "Invoices" }), context)).status).toBe(200);
    expect((await DELETE(request(), context)).status).toBe(200);
  });

  it("is not asked about in the person's own User Space", async () => {
    mocks.authorized.mockResolvedValue({ ok: true, space: { id: 3, kind: 2, groupId: null }, config: {} });
    expect((await DELETE(request(), context)).status).toBe(200);
    expect(mocks.otherCreator).not.toHaveBeenCalled();
  });
});
