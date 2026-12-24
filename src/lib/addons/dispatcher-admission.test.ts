import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";

vi.mock("server-only", () => ({}));

/**
 * The dispatcher decides a `site-user` route's Area and `requires` before the handler exists (0.12): the
 * effective Core roles must enter the Area, one condition of `requires` must hold, and a route in the App
 * asks for a signed-in member only. A refusal never reaches the handler.
 */

const state = vi.hoisted(() => ({
  seen: [] as string[],
  subject: null as null | Record<string, unknown>,
  subjectReads: 0,
  handed: null as unknown,
}));
const entry = vi.hoisted(() => {
  const manifest = {
    addonId: "@acme/shop",
    requiredCoreCapabilities: [],
    duties: [{ bit: 0, label: "Invoices", description: "Issues invoices." }],
    sourceLocale: "en",
    apiRoutes: [
      { id: "orders", method: "GET", path: "orders", handler: "orders", auth: "site-user", siteScoped: true,
        area: "intra", requires: [{ ladder: "@acme/shop", minLevel: "member" }] },
      { id: "settings", method: "PUT", path: "settings", handler: "settings", auth: "site-user", siteScoped: true,
        area: "intra", requires: [{ ladder: "@acme/shop", minLevel: "manager" }] },
      { id: "invoice", method: "POST", path: "invoice", handler: "invoice", auth: "site-user", siteScoped: true,
        area: "accounting", requires: [{ ladder: "@acme/shop", minLevel: "manager" }, { ladder: "@acme/shop", duty: 0 }] },
      { id: "mine", method: "GET", path: "mine", handler: "mine", auth: "site-user", siteScoped: true, area: "app" },
    ],
    hooks: [],
    jobs: [],
    commands: [],
  };
  const handler = (id: string) => () => {
    state.seen.push(id);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  const phisAddon = {
    manifest,
    apiHandlers: { orders: handler("orders"), settings: handler("settings"), invoice: handler("invoice"), mine: handler("mine") },
    hookHandlers: {},
  };
  return { flags: 1, manifest, manifestDigest: "digest", load: async () => ({ phisAddon }) };
});

vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({ "@acme/shop": entry }),
  readPhisAddonServability: () => "ok",
  isPhisAddonRuntimeManifestCurrent: () => true,
}));
vi.mock("@/lib/addons/registry-state", () => ({ verifyPhisAddonRegistryState: async () => "ready" }));
vi.mock("@/lib/addons/capabilities", () => ({
  buildPhisAddonCapabilities: (input: { actorAuthorization?: unknown }) => {
    state.handed = input.actorAuthorization;
    return {};
  },
}));
vi.mock("@/lib/addons/core-capabilities", () => ({ isPhisAddonCapabilityDeliverable: () => true }));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null, guardPhiTransportRequest: async () => null, guardPhiTransportKey: async () => null, guardPhiTransportHook: async () => null }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null, getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/site-context", () => ({
  resolveSiteFromHeaders: async () => ({
    id: 3, key: "shop", name: "Shop", sourceLocale: "en", defaultLocale: "en", flags: 1,
    publicBaseUrl: "https://shop.example", timeZone: "UTC",
  }),
}));
vi.mock("@/db/user-sessions", () => ({
  getSessionFromRequest: async () => ({ userId: 9 }),
  touchSession: async () => undefined,
}));
vi.mock("@/db/user-site-memberships", () => ({
  getEffectiveUserSiteAuthorization: async () => {
    state.subjectReads += 1;
    return state.subject;
  },
}));

import { dispatchPhisAddonRequest } from "./dispatcher";

function viewer(coreRoleFlags: number, levelClaims: { ladder: string; level: number; duties: number }[] = [], enabled = true) {
  return {
    enabled,
    coreRoleFlags,
    roleClaims: coreRoleFlags ? [{ providerId: PHI_CORE_ROLE_PROVIDER_ID, flags: coreRoleFlags }] : [],
    levelClaims,
  };
}

async function call(method: string, path: string) {
  const response = await dispatchPhisAddonRequest(
    new NextRequest(`http://localhost/api/v1/addons/acme/shop/${path}`, { method, headers: { "x-phis-site-key": "shop" } }),
    "api",
    { scope: "acme", name: "shop", path: [path] },
  );
  return response.status;
}

describe("Area admission and requires, before the handler", () => {
  beforeEach(() => {
    state.seen.length = 0;
    state.subjectReads = 0;
  });

  it("admits Staff holding Member to an intra read, and refuses the same person a Manager route", async () => {
    state.subject = viewer(PhiBaseRole.Staff, [{ ladder: "@acme/shop", level: 1, duties: 0 }]);
    expect(await call("GET", "orders")).toBe(200);
    expect(await call("PUT", "settings")).toBe(403);
    expect(state.seen).toEqual(["orders"]);
  });

  it("refuses a level without the Area: a customer with a grant does not enter intra", async () => {
    state.subject = viewer(0, [{ ladder: "@acme/shop", level: 15, duties: 31 }]);
    expect(await call("GET", "orders")).toBe(403);
    expect(state.seen).toEqual([]);
  });

  it("refuses the Area without a level: reading needs at least Member", async () => {
    state.subject = viewer(PhiBaseRole.Maintainer);
    expect(await call("GET", "orders")).toBe(403);
  });

  it("keeps a Maintainer out of accounting, and lets an Accountant with the duty in (any one condition)", async () => {
    state.subject = viewer(PhiBaseRole.Maintainer, [{ ladder: "@acme/shop", level: 15, duties: 0 }]);
    expect(await call("POST", "invoice")).toBe(403);
    state.subject = viewer(PhiBaseRole.Accountant, [{ ladder: "@acme/shop", level: 3, duties: 1 }]);
    expect(await call("POST", "invoice")).toBe(200);
  });

  it("lets the Admin through every Area and level without a grant", async () => {
    state.subject = viewer(PhiBaseRole.Admin);
    expect(await call("PUT", "settings")).toBe(200);
    expect(await call("POST", "invoice")).toBe(200);
  });

  it("refuses a disabled membership whatever it holds", async () => {
    state.subject = viewer(PhiBaseRole.Admin, [], false);
    expect(await call("GET", "orders")).toBe(403);
  });

  it("hands the capabilities the standing it admitted on, so they do not read it again", async () => {
    state.subject = viewer(PhiBaseRole.Admin);
    expect(await call("GET", "orders")).toBe(200);
    expect(state.handed).toBe(state.subject);
    expect(state.subjectReads).toBe(1);
  });

  it("asks an App route for a signed-in member only, without reading the standing", async () => {
    state.subject = viewer(0);
    expect(await call("GET", "mine")).toBe(200);
    expect(state.subjectReads).toBe(0);
  });
});
