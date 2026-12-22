import { describe, expect, it, vi } from "vitest";

const discard = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/db/site-pages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-pages")>()),
  deleteSitePageDraftRevision: discard,
}));
vi.mock("@/lib/guards/site-admin-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/guards/site-admin-api")>()),
  requireSiteBuilderApiContext: async () => ({ context: { site: { id: 1, key: "site" } }, error: null }),
}));

import { NextRequest } from "next/server";

import { handleSiteCmsPageDelete } from "./site-cms-write-route";

describe("a Page route refuses an Area it does not know", () => {
  it("instead of discarding the Public draft of that path", async () => {
    const response = await handleSiteCmsPageDelete(
      new NextRequest("http://localhost/api/site/cms/page?area=ap&path=/x", { method: "DELETE" }),
    );

    expect(response.status).toBe(400);
    expect(discard).not.toHaveBeenCalled();
  });
});
