import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ references: vi.fn(), locked: vi.fn(), remove: vi.fn() }));
vi.mock("@/db/media", () => ({
  getMediaFolderBySiteAndId: async () => ({ id: 5, parentId: null, flags: 0 }),
  hasLockedMediaFolder: async () => false,
  hasLockedMediaFolderInBranch: mocks.locked,
  deleteMediaFolderBySite: mocks.remove,
  updateMediaFolder: vi.fn(),
  listMediaFolderDescendantIds: async () => [5, 6],
}));
vi.mock("@/lib/guards/site-media-api", () => ({
  requireMediaSpaceWriteContext: async () => ({ site: { id: 7, key: "example" }, session: { userId: 1 }, siteWide: true }),
  readRequestedMediaSpaceId: () => null,
  canChangeMediaFolders: async () => true,
}));
vi.mock("@/db/media-spaces", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/media-spaces")>()),
  resolveAuthorizedMediaSpace: async () => ({ ok: true, space: { id: 3 } }),
}));
vi.mock("@/lib/site-module-media-delete-guard", () => ({ collectInstalledModuleMediaFolderReferences: mocks.references }));
vi.mock("@/db/site-config", () => ({ clearSiteConfigCache: vi.fn() }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn(), normalizeLogThrowable: vi.fn() }));
import { DELETE } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.references.mockResolvedValue([]);
  mocks.locked.mockResolvedValue(false);
  mocks.remove.mockResolvedValue(true);
});
const remove = () => DELETE(new NextRequest("https://server.test/api/site/media/folders/5", { method: "DELETE" }), { params: Promise.resolve({ id: "5" }) });
describe("manual Folder branch deletion", () => {
  it("refuses an installed package's mapped descendant and names its package and key", async () => {
    mocks.references.mockResolvedValue([{ packageName: "@acme/pictures", key: "icons", folderId: 6 }]);
    const response = await remove();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "media_folder_in_use", message: expect.stringMatching(/@acme\/pictures.*key=icons.*folder=6.*Rebind.*remove/) });
    expect(mocks.references).toHaveBeenCalledWith(7, 3, 5);
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("deletes a branch with no installed-package reference", async () => {
    expect((await remove()).status).toBe(200);
    expect(mocks.remove).toHaveBeenCalledWith(7, 3, 5);
  });
  it("preserves the locked branch guard", async () => {
    mocks.locked.mockResolvedValue(true);
    const response = await remove();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "media_folder_locked" });
    expect(mocks.references).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
});
