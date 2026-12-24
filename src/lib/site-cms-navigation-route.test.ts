import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/log", async (original) => ({ ...await original<typeof import("@/lib/log")>(), logRuntimeEvent: () => undefined }));
vi.mock("@/lib/guards/site-admin-api", () => {
  const context = async () => ({ context: { site: { id: 1, key: "acme" }, session: { userId: 5 } }, error: null });
  return {
    requireSiteBuilderApiContext: context,
    requireSitePublisherApiContext: context,
    requireSiteReviewApiContext: context,
  };
});

import { handleSiteCmsNavigationDraftRead, handleSiteCmsNavigationRead } from "./site-cms-navigation-route";

/* A key that is none is the caller's mistake, refused before anything is read. */
describe("a navigation key without its Area", () => {
  it("is refused as invalid input by the reads", async () => {
    for (const read of [handleSiteCmsNavigationRead, handleSiteCmsNavigationDraftRead]) {
      const response = await read(new NextRequest("http://core.test/api/site/cms/navigation?key=header"));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "Navigation key must be formatted as area:key." });
    }
  });
});
