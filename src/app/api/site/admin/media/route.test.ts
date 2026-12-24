import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn());

vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteMaintainerApiContext: async () => ({ context: { site: { id: 1, key: "s" }, session: { userId: 2 } }, error: null }),
}));
vi.mock("@/db/media-spaces", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/db/media-spaces")>(),
  ensureSiteMediaConfig: vi.fn(),
  listAddonMediaSpaces: vi.fn(),
  readSiteMediaUsage: vi.fn(),
  updateSiteMediaConfig: update,
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));

import { PATCH } from "./route";

describe("PATCH /api/site/admin/media", () => {
  it("refuses the Site's media limit, which only the operator sets", async () => {
    const response = await PATCH(new NextRequest("https://site.invalid/api/site/admin/media", {
      method: "PATCH", body: JSON.stringify({ siteQuotaBytes: null }), headers: { "content-type": "application/json" },
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).details).toEqual(["siteQuotaBytes is set by the operator and cannot be set here."]);
    expect(update).not.toHaveBeenCalled();
  });
});
