import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

/* What an Add-on's rate limit class counts, through the real guard: every caller but a Site's own server. */

const KEY = "a".repeat(64);
const entry = vi.hoisted(() => {
  const manifest = {
    addonId: "@acme/shop",
    requiredCoreCapabilities: [],
    apiRoutes: [
      { id: "cart", method: "GET", path: "cart", handler: "cart", auth: "internal", siteScoped: true, rateLimitClass: "cart" },
    ],
    hooks: [{ id: "catalogue", method: "GET", path: "products", handler: "catalogue", siteScoped: true, rateLimitClass: "catalogue-read" }],
    jobs: [],
    commands: [],
  };
  const answer = () => new Response("{}", { headers: { "content-type": "application/json" } });
  const phisAddon = { manifest, apiHandlers: { cart: answer }, hookHandlers: { catalogue: answer } };
  return { flags: 1, manifest, manifestDigest: "digest", load: async () => ({ phisAddon }) };
});

vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({ "@acme/shop": entry }),
  readPhisAddonServability: () => "ok",
  isPhisAddonRuntimeManifestCurrent: () => true,
}));
vi.mock("@/lib/addons/registry-state", () => ({ verifyPhisAddonRegistryState: async () => "ready" }));
vi.mock("@/lib/addons/capabilities", () => ({ buildPhisAddonCapabilities: () => ({}) }));
vi.mock("@/lib/addons/core-capabilities", () => ({ isPhisAddonCapabilityDeliverable: () => true }));
vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getPhisConfigSync: () => ({ api: { internalToken: "operator-token" } }),
}));
vi.mock("@/db/site-credentials.mts", () => ({
  findPhisSiteCredentialWithDb: async (_db: unknown, input: { secretHash: Buffer }) =>
    input.secretHash.equals(createHash("sha256").update(KEY).digest()) ? { id: "key", siteId: 3 } : null,
  notePhisSiteCredentialUseWithDb: async () => {},
}));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/lib/site-context", () => ({
  resolveSiteFromHeaders: async () => ({
    id: 3, key: "shop", name: "Shop", sourceLocale: "en", defaultLocale: "en", flags: 1,
    publicBaseUrl: "https://shop.example", timeZone: "UTC",
  }),
}));

import { resetApiV1SiteKeyCacheForTest } from "@/lib/api-v1-guard";
import { getPhiTransportDoorMark } from "@/lib/transport-door";
import { resetRateLimitsForTest } from "@/lib/rate-limit";
import { dispatchPhisAddonRequest } from "./dispatcher";

async function statuses(headers: Record<string, string>, kind: "hook" | "api" = "hook", count = 61) {
  const seen = new Set<number>();
  let last = 0;
  for (let index = 0; index < count; index += 1) {
    const path = kind === "hook" ? "products" : "cart";
    const response = await dispatchPhisAddonRequest(
      new NextRequest(`http://localhost/api/v1/${kind}/acme/shop/${path}`, {
        headers: { "user-agent": "phis-ui/test", "x-phis-site-key": "shop", ...headers },
      }),
      kind,
      { scope: "acme", name: "shop", path: [path] },
    );
    last = response.status;
    seen.add(last);
  }
  return { seen: [...seen], last };
}

describe("an Add-on's rate limit class", () => {
  beforeEach(() => {
    resetRateLimitsForTest();
    resetApiV1SiteKeyCacheForTest();
  });

  it("does not count a Site's own server reading a hook", async () => {
    expect((await statuses({ "x-phis-token": KEY }, "hook", 200)).seen).toEqual([200]);
    // Over the transport port too, where the key is what lets a hook in.
    const transport = { "x-phis-token": KEY, "x-phis-transport-door": getPhiTransportDoorMark(), "x-phis-transport-address": "203.0.113.5" };
    expect((await statuses(transport)).seen).toEqual([200]);
  });

  it("counts a visitor by the address the Site names, key or no key", async () => {
    expect(await statuses({ "x-forwarded-for": "198.51.100.1" })).toEqual({ seen: [200, 429], last: 429 });
    expect(await statuses({ "x-forwarded-for": "198.51.100.2", "x-phis-token": KEY })).toEqual({ seen: [200, 429], last: 429 });
    expect((await statuses({ "x-forwarded-for": "198.51.100.3" }, "hook", 1)).last).toBe(200);
  });

  it("counts everybody else without an address together: no key, a wrong key, a relayed visitor", async () => {
    for (const headers of [
      {}, { "x-phis-token": "f".repeat(64) }, { "x-phis-token": KEY, "x-forwarded-host": "shop.example" },
    ] as Record<string, string>[]) {
      resetRateLimitsForTest();
      expect(await statuses(headers), JSON.stringify(headers)).toEqual({ seen: [200, 429], last: 429 });
    }
  });

  it("counts an API route as before, the Site's own server included", async () => {
    expect(await statuses({ "x-phis-token": KEY }, "api")).toEqual({ seen: [200, 429], last: 429 });
  });
});
