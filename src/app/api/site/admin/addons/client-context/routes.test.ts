import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  states: vi.fn(),
  installed: {} as Record<string, unknown>,
}));

vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null, getApiV1TokenMode: () => "internal" }));
vi.mock("@/lib/site-context", () => ({ requireSiteFromRequest: async () => ({ id: 4, key: "example" }) }));
vi.mock("@/db/site-request-actor", () => ({ getSiteRequestActorFromRequest: mocks.actor }));
vi.mock("@/db/user-sessions", () => ({ touchSession: async () => undefined }));
vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: () => mocks.installed }));
vi.mock("@/db/server-addons", () => ({ readPhisAddonCapabilityStates: mocks.states }));

import { GET } from "./route";

const actorWith = (flags: number) => ({
  session: { userId: 7 },
  siteRole: { enabled: true, roleClaims: flags ? [{ providerId: PHI_CORE_ROLE_PROVIDER_ID, flags }] : [], groupClaims: [] },
});
const call = () => GET(new NextRequest("https://server.test/api/site/admin/addons/client-context"));
const state = (enabled: boolean, status = "ready") => ({
  registry: { globallyEnabled: true },
  siteState: { requestedEnabled: enabled, configurationStatus: status, diagnosticCode: null },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.actor.mockResolvedValue(actorWith(PhiBaseRole.Admin));
  mocks.installed = {
    "@acme/releases": { manifest: { name: "Releases", requestContext: ["userAgent", "platform"] } },
    "@acme/off": { manifest: { name: "Off", requestContext: ["languages"] } },
    "@acme/none": { manifest: { name: "None" } },
  };
  mocks.states.mockResolvedValue(new Map([
    ["@acme/releases", state(true)],
    ["@acme/off", state(false)],
    ["@acme/none", state(true)],
  ]));
});

describe("GET /api/site/admin/addons/client-context", () => {
  it("lists the active Add-ons that ask for client fields", async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ addons: [{ addonId: "@acme/releases", name: "Releases", fields: ["userAgent", "platform"] }] });
  });

  it("is the Site Admin's only", async () => {
    mocks.actor.mockResolvedValue(actorWith(0));
    expect((await call()).status).toBeGreaterThanOrEqual(401);
    expect(mocks.states).not.toHaveBeenCalled();
  });
});
