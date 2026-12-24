import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhisConfig } from "@/lib/config-core";

const mocks = vi.hoisted(() => ({
  getPhisConfigSync: vi.fn(),
  site: vi.fn(),
  record: vi.fn(),
  rows: vi.fn(),
  proposals: vi.fn(),
}));

vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getPhisConfigSync: mocks.getPhisConfigSync,
}));
vi.mock("@/lib/site-context", () => ({ resolveSiteFromHeaders: mocks.site }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
// "site-key" is a key of whichever Site the request names; nothing else is one.
vi.mock("@/db/site-credentials.mts", async () => {
  const { createHash } = await import("node:crypto");
  const siteKeyHash = createHash("sha256").update("site-key").digest();
  return {
    findPhisSiteCredentialWithDb: async (_db: unknown, input: { secretHash: Buffer }) =>
      input.secretHash.equals(siteKeyHash) ? { id: "key-1", siteId: 1 } : null,
    notePhisSiteCredentialUseWithDb: async () => undefined,
  };
});
vi.mock("@/db/site-module-products.mts", () => ({ listSiteModuleProducts: mocks.rows, listSiteModuleProductProposals: mocks.proposals }));
vi.mock("@/lib/module-products-apply", () => ({ recordModuleProductProposals: mocks.record }));

import { GET, POST } from "./route";

const SITE = { id: 1, key: "acme", publicBaseUrl: "https://acme.test", timeZone: "UTC" };
/** The Site's own key: reading, and handing proposals over. */
const INTERNAL = { "user-agent": "t", "x-phis-token": "site-key", "x-phis-site-key": "acme", "content-type": "application/json" };
/** The operator's token, which these routes do not take. */
const OPERATOR = { ...INTERNAL, "x-phis-token": "internal-token" };

function post(body: unknown, headers: Record<string, string> = INTERNAL) {
  return POST(new Request("https://core.test/api/v1/module-products", { method: "POST", headers, body: JSON.stringify(body) }));
}

describe("the Module products routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPhisConfigSync.mockReturnValue({ api: { internalToken: "internal-token", publicToken: "public-token", disableRateLimit: true } } as PhisConfig);
    mocks.site.mockResolvedValue(SITE);
    mocks.rows.mockResolvedValue([]);
    mocks.proposals.mockResolvedValue([]);
    mocks.record.mockResolvedValue([{ packageName: "@acme/site", key: "pro", productKey: "acme.site.pro", status: "waiting", reason: "activation" }]);
  });

  it("refuse no token and the public token before the Site is looked up", async () => {
    for (const token of [undefined, "public-token", "wrong"]) {
      const headers: Record<string, string> = { "user-agent": "t", "x-phis-site-key": "acme", ...(token ? { "x-phis-token": token } : {}) };
      expect((await GET(new Request("https://core.test/api/v1/module-products", { headers }))).status).toBe(403);
      expect((await post({}, headers)).status).toBe(403);
    }
    expect(mocks.site).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("read and take hand-overs by the Site's key only", async () => {
    expect((await GET(new Request("https://core.test/api/v1/module-products", { headers: OPERATOR }))).status).toBe(403);
    expect((await post({ package: "@acme/site", proposals: [] }, OPERATOR)).status).toBe(403);
    expect(mocks.site).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("answer 404 for a Site they do not know", async () => {
    mocks.site.mockResolvedValue(null);
    expect((await GET(new Request("https://core.test/api/v1/module-products", { headers: INTERNAL }))).status).toBe(404);
    expect((await post({ package: "@acme/site", proposals: [] })).status).toBe(404);
  });

  it("list the Site's taken proposals, and the ones Core keeps with why they wait", async () => {
    mocks.rows.mockResolvedValue([{ packageName: "@acme/site", key: "pro", productKey: "acme.site.pro", flags: 0, createdAt: "x" }]);
    mocks.proposals.mockResolvedValue([{ packageName: "@acme/site", key: "basic", proposal: { key: "basic", sourceLocale: "en", title: "Basic" }, waitingReason: "supplier_refused", waitingDetail: "No." }]);
    const response = await GET(new Request("https://core.test/api/v1/module-products", { headers: INTERNAL }));
    expect(await response.json()).toEqual({
      rows: [{ packageName: "@acme/site", key: "pro", productKey: "acme.site.pro", flags: 0, createdAt: "x" }],
      proposals: [{ packageName: "@acme/site", key: "basic", waitingReason: "supplier_refused", waitingDetail: "No." }],
    });
    expect(mocks.rows).toHaveBeenCalledWith({}, 1);
  });

  it("refuse a body that is not a hand-over", async () => {
    expect((await post({ package: "@acme/site" })).status).toBe(400);
    expect((await post({ package: "not a name", proposals: [] })).status).toBe(400);
    expect((await post({ package: "@acme/site", proposals: [], as: "9" })).status).toBe(400);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("keep a package's whole list of proposals when it is handed over, and refuse it whole on one that is not valid", async () => {
    const response = await post({ package: "@acme/site", proposals: [{ key: "pro", sourceLocale: "en", title: "Pro", gallery: ["shot"] }] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [{ packageName: "@acme/site", key: "pro", productKey: "acme.site.pro", status: "waiting", reason: "activation" }] });
    expect(mocks.record).toHaveBeenCalledWith(SITE, { packageName: "@acme/site", proposals: [{ key: "pro", sourceLocale: "en", title: "Pro", gallery: ["shot"] }] });
    expect((await post({ package: "@acme/site", proposals: [] })).status).toBe(200);
    expect(mocks.record).toHaveBeenLastCalledWith(SITE, { packageName: "@acme/site", proposals: [] });
    mocks.record.mockClear();
    expect((await post({ package: "@acme/site", proposals: [{ key: "pro", sourceLocale: "en", title: "Pro" }, { key: "bad" }] })).status).toBe(400);
    expect((await post({ package: "@acme/site", proposals: [{ key: "pro", sourceLocale: "en", title: "Pro" }, { key: "pro", sourceLocale: "en", title: "Again" }] })).status).toBe(400);
    // A language Core does not know, or none at all, refuses the hand-over too.
    expect((await post({ package: "@acme/site", proposals: [{ key: "pro", sourceLocale: "xx-nowhere", title: "Pro" }] })).status).toBe(400);
    expect((await post({ package: "@acme/site", proposals: [{ key: "pro", title: "Pro" }] })).status).toBe(400);
    expect(mocks.record).not.toHaveBeenCalled();
  });
});
