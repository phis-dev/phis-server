import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ assets: vi.fn(), folders: vi.fn(), reported: vi.fn(), pool: { query: vi.fn() } }));
vi.mock("@/db/site-module-media", () => ({ listSiteModuleMediaAssetReferences: mocks.assets, listSiteModuleMediaFolderBranchReferences: mocks.folders }));
vi.mock("@/lib/db", () => ({ getPool: () => mocks.pool }));
vi.mock("@/db/site-builds.mts", () => ({ readPhisReportedSitePackageNames: mocks.reported }));

import { collectInstalledModuleMediaAssetReferences, collectInstalledModuleMediaFolderReferences } from "./site-module-media-delete-guard";

const row = { siteKey: "example", packageName: "@acme/pictures", key: "icon" };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.assets.mockResolvedValue([row]);
  mocks.folders.mockResolvedValue([{ ...row, folderId: 5 }]);
  mocks.reported.mockResolvedValue(new Set([row.packageName]));
});

describe("Module media manual deletion guards", () => {
  it("counts every reference while no host of the Site has reported a build", async () => {
    mocks.reported.mockResolvedValue(null);
    expect(await collectInstalledModuleMediaAssetReferences(7, 9)).toEqual([row]);
  });
  it("counts a reference of a package a reported release holds, and asks again for every deletion", async () => {
    expect(await collectInstalledModuleMediaAssetReferences(7, 9)).toEqual([row]);
    mocks.reported.mockResolvedValue(new Set(["@acme/other"]));
    expect(await collectInstalledModuleMediaAssetReferences(7, 9)).toEqual([]);
    expect(mocks.reported).toHaveBeenCalledTimes(2);
    expect(mocks.reported).toHaveBeenCalledWith(mocks.pool, 7);
  });
  it("checks folder branch references the same way", async () => {
    expect(await collectInstalledModuleMediaFolderReferences(7, 3, 5)).toEqual([{ ...row, folderId: 5 }]);
    expect(mocks.folders).toHaveBeenCalledWith(mocks.pool, 7, 3, 5);
    mocks.reported.mockResolvedValue(new Set());
    expect(await collectInstalledModuleMediaFolderReferences(7, 3, 5)).toEqual([]);
  });
  it("does not ask for a report where nothing refers to the Asset", async () => {
    mocks.assets.mockResolvedValue([]);
    expect(await collectInstalledModuleMediaAssetReferences(7, 9)).toEqual([]);
    expect(mocks.reported).not.toHaveBeenCalled();
  });
  it("does not turn an unreadable report into permission to delete", async () => {
    mocks.reported.mockRejectedValue(new Error("no connection"));
    await expect(collectInstalledModuleMediaAssetReferences(7, 9)).rejects.toThrow("no connection");
  });
});
