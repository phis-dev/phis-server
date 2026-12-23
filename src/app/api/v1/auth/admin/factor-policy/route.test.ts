import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  updatePolicy: vi.fn(),
  upsertMethod: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/site-auth/admin-sections", () => ({
  requireAuthAdminSectionWrite: async (request: NextRequest) => ({
    ok: true,
    context: { siteId: 7, siteKey: "example", userId: 1 },
    body: await request.json(),
  }),
  updateSiteAuthPolicySections: mocks.updatePolicy,
  buildAuthAdminSectionSettings: async () => ({ factorPolicy: { answered: true } }),
}));
vi.mock("@/db/site-auth", async () => {
  const actual = await vi.importActual<typeof import("@/db/site-auth")>("@/db/site-auth");
  return {
    parseSiteAuthFactorPolicy: actual.parseSiteAuthFactorPolicy,
    listSiteAuthMethods: async () => [],
    upsertSiteAuthMethod: mocks.upsertMethod,
  };
});
vi.mock("@/lib/db", () => ({ getPool: vi.fn(), withTransaction: vi.fn() }));

import { PATCH } from "./route";

const patch = (body: unknown) => PATCH(new NextRequest("https://server.test/api/v1/auth/admin/factor-policy", {
  method: "PATCH",
  body: JSON.stringify(body),
}));

beforeEach(() => {
  mocks.updatePolicy.mockReset();
  mocks.upsertMethod.mockReset();
});

describe("PATCH admin/factor-policy", () => {
  it("stores the audience as flags and the deadline as given", async () => {
    const response = await patch({ required: true, audience: ["staff", "customers"], graceUntil: "2026-12-31T23:00:00.000Z", recoveryCodes: false });

    expect(response.status).toBe(200);
    expect(mocks.updatePolicy).toHaveBeenCalledWith(7, {
      factorPolicy: { requirement: "second-factor", graceUntil: "2026-12-31T23:00:00.000Z", audienceFlags: 3 },
      recoveryPolicy: { recoveryCodes: false },
    });
  });

  it("keeps the audience of a policy that requires nothing", async () => {
    const response = await patch({ required: false, audience: ["customers"], graceUntil: null, recoveryCodes: true });

    expect(response.status).toBe(200);
    expect(mocks.updatePolicy).toHaveBeenCalledWith(7, {
      factorPolicy: { requirement: null, graceUntil: null, audienceFlags: 2 },
      recoveryPolicy: { recoveryCodes: true },
    });
  });

  it.each([
    ["a requirement without an audience", { required: true, audience: [], graceUntil: null }],
    ["an unknown audience", { required: true, audience: ["admins"], graceUntil: null }],
    ["a missing audience", { required: false, graceUntil: null }],
    ["a missing deadline", { required: true, audience: ["staff"] }],
    ["a deadline that is no instant", { required: true, audience: ["staff"], graceUntil: "soon" }],
    ["a non-boolean requirement", { required: "yes", audience: ["staff"], graceUntil: null }],
    ["a missing recovery code switch", { required: true, audience: ["staff"], graceUntil: null }],
  ])("rejects %s", async (_name, body) => {
    const response = await patch(body);

    expect(response.status).toBe(400);
    expect(mocks.updatePolicy).not.toHaveBeenCalled();
  });
});
