import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ setQuota: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteMaintainerApiContext: async () => ({
    error: null,
    context: { site: { id: 7, key: "example" }, session: { userId: 3 } },
  }),
}));
vi.mock("@/db/media-spaces", () => ({
  PhisMediaSpaceKind: { User: 2, Group: 3 },
  getMediaSpaceById: async () => ({ id: 11, kind: 3, quotaBytes: null, defaultStorageProfileId: 1 }),
  setMediaSpaceQuotaBytes: mocks.setQuota,
  // A ceiling far below what is asked for: it does not bind this route.
  ensureSiteMediaConfig: async () => ({ maxGroupQuotaBytes: 10 }),
  resolveMediaQuotaCeilingBytes: () => 10,
}));
vi.mock("@/db/media-storage-settings", () => ({}));
vi.mock("@/lib/db", () => ({ getPool: vi.fn() }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/media-storage-readiness", () => ({}));

import { PATCH } from "./route";

describe("the Admin's Space quota", () => {
  it("may pass the Site's ceiling, which Maintainer and Admin set themselves", async () => {
    mocks.setQuota.mockResolvedValue({ quotaBytes: 5_000 });
    const response = await PATCH(
      new NextRequest("https://server.test/api/site/admin/media/spaces/11", {
        method: "PATCH",
        body: JSON.stringify({ quotaBytes: 5_000 }),
      }),
      { params: Promise.resolve({ id: "11" }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.setQuota).toHaveBeenCalledWith(7, 11, 5_000);
  });
});
