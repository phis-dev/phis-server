import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  replaceReferences: vi.fn(async () => {}),
  scope: vi.fn(async () => ({ id: 3, publishedRevisionId: 10, workingDraftRevisionId: null })),
  revision: vi.fn(),
  // What this Site has: Asset 4 and Page scope 6.
  query: vi.fn(async (sql: string, params: unknown[]) => {
    const has = sql.includes("media_assets") ? [4] : [6];
    return { rows: (params[1] as number[]).filter((id) => has.includes(id)).map((id) => ({ id })) };
  }),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({
  getPool: vi.fn(),
  withTransaction: (run: (client: unknown) => unknown) => run({ query: mocks.query }),
}));
vi.mock("@/db/site-revision-scopes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-revision-scopes")>()),
  getSiteKeyedScopeWithDb: mocks.scope,
  getSiteRevisionByIdWithDb: mocks.revision,
  insertSiteRevisionWithDb: vi.fn(async () => ({ id: 12 })),
  setSiteRevisionScopePointersWithDb: vi.fn(),
  replaceSiteRevisionReferencesWithDb: mocks.replaceReferences,
}));

import { createPhiPageReference } from "@/lib/internal-references";

import { collectSiteCmsReferences, replaceSiteCmsReferencesWithDb } from "./site-cms-references";
import { restoreSiteRevision } from "./site-revisions";

/*
 * The Page, Navigation and Theme publishes index nothing, so a restored Draft that arrived without
 * rows would go live without them and the delete guard would let go of what it shows.
 */
describe("restoring a revision indexes the Draft it creates", () => {
  beforeEach(() => {
    mocks.replaceReferences.mockClear();
    mocks.query.mockClear();
  });

  const restore = async (input: Parameters<typeof restoreSiteRevision>[1], treeJson: Record<string, unknown>) => {
    mocks.revision.mockResolvedValue({ id: input.revisionId, scopeId: 3, flags: 0, treeJson });
    await restoreSiteRevision(1, input);
  };

  it("under the new revision, for a Theme", async () => {
    await restore({ kind: "theme", revisionId: 9 }, { theme: { brand: { assetId: 4 } } });

    expect(mocks.replaceReferences).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      siteId: 1,
      scopeId: 3,
      revisionId: 12,
      references: [{ location: "/theme/brand/assetId", reference: { kind: "asset", assetId: 4 } }],
    });
  });

  it("leaving out the targets this Site no longer has", async () => {
    const page = (pageScopeId: number) => createPhiPageReference({ kind: "site", pageScopeId });
    await restore({ kind: "navigation", key: "public:main", revisionId: 9 }, {
      items: [
        { assetId: 4 },
        { assetId: 5 },
        { target: { reference: page(6) } },
        { target: { reference: page(7) } },
      ],
    });

    expect(mocks.replaceReferences).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      references: [
        expect.objectContaining({ location: "/items/0/assetId" }),
        expect.objectContaining({ location: "/items/2/target/reference" }),
      ],
    }));
    // Asked for this Site only.
    expect(mocks.query.mock.calls.map(([, params]) => params[0])).toEqual([1, 1]);
  });

  it("while the indexing a save does still refuses the dead Asset", async () => {
    await expect(replaceSiteCmsReferencesWithDb({ query: mocks.query } as never, {
      siteId: 1,
      sourceKind: 2,
      sourceScopeId: 3,
      sourceRevisionId: 13,
      references: collectSiteCmsReferences({ assetId: 5 }),
    })).rejects.toThrow("CMS Asset reference #5 is not owned by this Site Media Space.");
  });

  it("under the new revision, for a Navigation", async () => {
    await restore({ kind: "navigation", key: "public:main", revisionId: 9 }, { items: [{ assetId: 4 }] });

    expect(mocks.replaceReferences).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      siteId: 1,
      scopeId: 3,
      revisionId: 12,
      references: [{ location: "/items/0/assetId", reference: { kind: "asset", assetId: 4 } }],
    });
  });
});
