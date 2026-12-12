import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ assets: vi.fn(), folders: vi.fn(), read: vi.fn(), pool: { query: vi.fn() } }));
vi.mock("@/db/site-module-media", () => ({ listSiteModuleMediaAssetReferences: mocks.assets, listSiteModuleMediaFolderBranchReferences: mocks.folders }));
vi.mock("@/lib/db", () => ({ getPool: () => mocks.pool }));
vi.mock("@/lib/config-files", () => ({ resolvePhiConfigPaths: () => ({ root: "/test-stage" }) }));
vi.mock("@/lib/site-module-desired-state.mts", () => ({ readSiteModuleDesiredState: mocks.read }));

import { collectInstalledModuleMediaAssetReferences, collectInstalledModuleMediaFolderReferences } from "./site-module-media-delete-guard";

const row = { siteKey: "example", packageName: "@acme/pictures", key: "icon" };
const installed = { formatVersion: 1, sites: { example: { modules: [{ packageName: row.packageName, origin: "local" }] } } };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.assets.mockResolvedValue([row]);
  mocks.folders.mockResolvedValue([{ ...row, folderId: 5 }]);
  mocks.read.mockReturnValue(installed);
});

describe("installed Module media manual deletion guards", () => {
  it("reads current desired state from the runtime stage for every check, without caching", async () => {
    expect(await collectInstalledModuleMediaAssetReferences(7, 9)).toEqual([row]);
    mocks.read.mockReturnValue({ formatVersion: 1, sites: {} });
    expect(await collectInstalledModuleMediaAssetReferences(7, 9)).toEqual([]);
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(mocks.read).toHaveBeenCalledWith("/test-stage");
    expect(mocks.assets).toHaveBeenCalledWith(mocks.pool, 7, 9);
  });
  it("disregards a package installed only for another Site", async () => {
    mocks.read.mockReturnValue({ formatVersion: 1, sites: { other: installed.sites.example } });
    expect(await collectInstalledModuleMediaAssetReferences(7, 9)).toEqual([]);
  });
  it("checks branch references against installed packages in the same Site", async () => {
    expect(await collectInstalledModuleMediaFolderReferences(7, 3, 5)).toEqual([{ ...row, folderId: 5 }]);
    expect(mocks.folders).toHaveBeenCalledWith(mocks.pool, 7, 3, 5);
    mocks.read.mockReturnValue({ formatVersion: 1, sites: {} });
    expect(await collectInstalledModuleMediaFolderReferences(7, 3, 5)).toEqual([]);
  });
  it("does not turn unreadable desired state into permission to delete", async () => {
    mocks.read.mockImplementation(() => { throw new Error("Invalid desired state"); });
    await expect(collectInstalledModuleMediaAssetReferences(7, 9)).rejects.toThrow("Invalid desired state");
  });
});
