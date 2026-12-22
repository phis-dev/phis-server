import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), scope: vi.fn(), revision: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({
  getPool: () => ({ query: mocks.query }),
  withTransaction: (run: (client: unknown) => unknown) => run({ query: mocks.query }),
}));
vi.mock("@/db/site-page-scope.mts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-page-scope.mts")>()),
  getSitePageScopeWithDb: mocks.scope,
}));
vi.mock("@/db/site-revision-scopes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-revision-scopes")>()),
  getSiteRevisionByIdWithDb: mocks.revision,
}));

import { readSitePageMetaMessageIds } from "./site-pages";

describe("the message ids a Page save carries over", () => {
  it("are read from the stored Draft without resolving its tree", async () => {
    mocks.scope.mockResolvedValue({ id: 3, publishedRevisionId: 10, workingDraftRevisionId: 11 });
    mocks.revision.mockResolvedValue({ id: 11, scopeId: 3, flags: 0, treeJson: { page: { titleMsgId: 5 } } });

    await expect(readSitePageMetaMessageIds(1, 1, { kind: "path", path: "/x" }))
      .resolves.toEqual({ titleMsgId: 5, descriptionMsgId: null });
    expect(mocks.revision).toHaveBeenCalledWith(expect.anything(), expect.anything(), 11);
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
