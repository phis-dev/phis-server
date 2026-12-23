import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  merged: vi.fn(), runtime: vi.fn(), write: vi.fn(), deleteSite: vi.fn(), redirect: vi.fn(),
}));

vi.mock("@/lib/config-files", () => ({
  getPhiRuntimeConfigPath: () => "/nowhere/phis-runtime.json",
  readMergedPhiConfigSync: mocks.merged,
  readPhiRuntimeConfigSync: mocks.runtime,
  writePhiRuntimeConfigSync: mocks.write,
}));
vi.mock("@/lib/config", () => ({ isBootstrapEnabled: () => false, resetPhisConfigCache: vi.fn() }));
vi.mock("@/lib/operator-auth", () => ({ getOperatorSession: async () => ({ user: "operator" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/db/sites", () => ({ createSite: vi.fn(), deleteSite: mocks.deleteSite, listSites: vi.fn(), updateSiteSettings: vi.fn() }));
vi.mock("@/db/translations", () => ({ deleteSiteTranslatedVariantsForLocale: vi.fn() }));
vi.mock("@/lib/addons/services", () => ({ listPhisServiceProviders: () => [] }));

import { closeOperatorTranslationWriteWindow, deleteOperatorSite, openOperatorTranslationWriteWindow } from "./actions";

/** What only the merged configuration holds: a default and a value of phis-config.json. */
const merged = { api: { publicToken: "static" }, translation: { mode: "none", allowPublicWrites: true } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.merged.mockReturnValue(merged);
  mocks.runtime.mockReturnValue({ database: { uri: "postgres://x" } });
});

describe("the translation write window", () => {
  it("adds its end to the runtime file and copies nothing else into it", async () => {
    await openOperatorTranslationWriteWindow();
    expect(mocks.write).toHaveBeenCalledWith({
      database: { uri: "postgres://x" },
      translation: { allowPublicWritesUntil: expect.any(String) },
    });
    await closeOperatorTranslationWriteWindow();
    expect(mocks.write).toHaveBeenLastCalledWith({
      database: { uri: "postgres://x" },
      translation: { allowPublicWritesUntil: "" },
    });
  });
});

describe("removing a Site", () => {
  const remove = async () => {
    const form = new FormData();
    form.set("siteId", "4");
    await deleteOperatorSite(form);
    return new URL(mocks.redirect.mock.lastCall![0], "http://operator.test").searchParams;
  };

  it("says which billing document files stay in storage", async () => {
    mocks.deleteSite.mockResolvedValue({ billingDocuments: 2 });
    const answer = await remove();
    expect(mocks.deleteSite).toHaveBeenCalledWith(4);
    expect(answer.get("siteNotice")).toContain("2  billing document files");
  });

  it("says nothing where nothing stays", async () => {
    mocks.deleteSite.mockResolvedValue({ billingDocuments: 0 });
    expect((await remove()).get("siteNotice")).toBeNull();
  });
});
