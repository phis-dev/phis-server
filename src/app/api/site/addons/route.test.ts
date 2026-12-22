import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { PHI_CORE_ROLE_PROVIDER_ID, PhiBaseRole } from "@phis/contracts/access";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({ actor: vi.fn(), installed: {} as Record<string, unknown> }));

vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null, readApiV1TokenMode: async () => "site" }));
vi.mock("@/lib/site-context", () => ({ resolveSiteFromHeaders: async () => ({ id: 4, key: "example" }) }));
vi.mock("@/db/site-request-actor", () => ({ getSiteRequestActorFromRequest: mocks.actor }));
vi.mock("@/db/user-sessions", () => ({ touchSession: async () => undefined }));
vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: () => mocks.installed }));

import { GET } from "./route";

const actorWith = (flags: number) => ({
  session: { userId: 7 },
  siteRole: { enabled: true, roleClaims: flags ? [{ providerId: PHI_CORE_ROLE_PROVIDER_ID, flags }] : [], groupClaims: [] },
});
const call = () => GET(new NextRequest("https://server.test/api/site/addons"));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.installed = {
    "@acme/crm": { flags: 1, manifest: { name: "Acme CRM" } },
    "@acme/blog": { flags: 1, manifest: { name: "Acme Blog" } },
  };
});

describe("GET /api/site/addons", () => {
  it.each([PhiBaseRole.Staff, PhiBaseRole.Supporter, PhiBaseRole.Accountant, PhiBaseRole.Admin])("answers Staff with role %s", async (flags) => {
    mocks.actor.mockResolvedValue(actorWith(flags));
    const response = await call();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      addons: [{ id: "@acme/blog", name: "Acme Blog" }, { id: "@acme/crm", name: "Acme CRM" }],
    });
  });

  it("refuses a customer without a Core role", async () => {
    mocks.actor.mockResolvedValue(actorWith(0));
    expect((await call()).status).toBe(403);
  });

  it("refuses an anonymous request", async () => {
    mocks.actor.mockResolvedValue(null);
    expect((await call()).status).toBe(401);
  });
});
