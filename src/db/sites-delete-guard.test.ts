import { beforeEach, describe, expect, it, vi } from "vitest";

/** The operator console's Site removal refuses what `phis site del` refuses without `--force`. */

const mocks = vi.hoisted(() => ({ stored: vi.fn(), transaction: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({
  getPool: () => ({ query: async () => ({ rows: [{ key: "acme", hostname: "acme.test" }] }) }),
  withTransaction: mocks.transaction,
}));
vi.mock("@/db/cli-site-objects.mts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/cli-site-objects.mts")>()),
  readPhisSiteStoredObjects: mocks.stored,
}));
vi.mock("@/db/site-config", () => ({ clearSiteConfigCache: vi.fn() }));

import { deleteSite } from "@/db/sites";

function stored(assets: number, billingDocuments: number) {
  return {
    media: {
      assets: Array.from({ length: assets }, () => ({})), variants: [], fontSubsets: [], pendingRemovals: [], uploads: [],
    },
    cdnFileKeys: [], cdnUploads: [], addonStores: [], billingDocuments,
  };
}

beforeEach(() => vi.clearAllMocks());

describe("removing a Site that still has stored objects", () => {
  it("is refused, naming what would stay and the command that removes it", async () => {
    mocks.stored.mockResolvedValue(stored(3, 1));
    await expect(deleteSite(4)).rejects.toThrow(/3  media files, 1  billing document files.*phis site del --key acme --force/u);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("goes ahead where only billing document files stay", async () => {
    mocks.stored.mockResolvedValue(stored(0, 2));
    await expect(deleteSite(4)).resolves.toEqual({ billingDocuments: 2 });
    expect(mocks.transaction).toHaveBeenCalled();
  });
});
