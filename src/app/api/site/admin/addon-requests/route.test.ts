import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/db/server-addon-sites.mts", () => ({ readPhisAddonSiteStates: async () => [] }));
vi.mock("@/db/site-addon-requests.mts", () => ({
  createPhisSiteAddonRequestWithDb: mocks.create,
  listPhisSiteAddonRequestsWithDb: vi.fn(),
  withdrawPhisSiteAddonRequestWithDb: vi.fn(),
  PHIS_SITE_ADDON_REQUESTS_OPEN_MAX: 10,
  PHIS_SITE_ADDON_REQUESTS_PER_DAY_MAX: 20,
}));
vi.mock("@/lib/addons/site-requests", () => ({ notifyPhisOperatorsOfAddonRequest: vi.fn(), viewPhisSiteAddonRequest: vi.fn() }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}), withTransaction: async (body: (client: object) => unknown) => body({}) }));
vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteAdminOnlyApiContext: async () => ({
    context: { site: { id: 7, key: "example" }, session: { userId: 42 } },
    error: null,
  }),
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));

import { POST } from "./route";

const ask = () => POST(new NextRequest("https://server.test/api/site/admin/addon-requests", {
  method: "POST",
  body: JSON.stringify({ addonId: "@phis/shop" }),
}));

describe("POST admin/addon-requests", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["too_many_open", 429],
    ["too_many_today", 429],
    ["already_requested", 409],
  ])("answers %s with its code", async (reason, status) => {
    mocks.create.mockResolvedValue({ ok: false, reason });
    const response = await ask();
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code: reason, error: expect.any(String) });
  });
});
