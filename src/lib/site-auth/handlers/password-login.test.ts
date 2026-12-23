import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { resetRateLimitsForTest } from "@/lib/rate-limit";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  getUser: vi.fn(),
  authorization: vi.fn(),
  verify: vi.fn(),
  verifyAbsent: vi.fn(),
  begin: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/config", () => ({ getPhisConfigSync: () => ({}) }));
vi.mock("@/lib/site-auth/authenticated-site-user", () => ({
  requireCsrfCheckedSite: async () => ({ ok: true, site: { id: 1, key: "acme", defaultLocale: "de" } }),
}));
vi.mock("@/db/site-auth", () => ({
  readSiteAuthSettings: mocks.settings,
  getSiteAuthLimits: async () => ({ passwordMinLength: 10, recoveryCodes: false }),
  getSiteAuthMethod: vi.fn(),
  pickSiteAuthMethod: (methods: Array<{ methodKey: string }>, key: string) =>
    methods.find((method) => method.methodKey === key) ?? null,
}));
vi.mock("@/db/sites", () => ({ getSiteRuntimeConfig: async () => null }));
vi.mock("@/db/user-accounts", () => ({ getUserAccountByEmail: mocks.getUser }));
vi.mock("@/db/user-site-memberships", () => ({
  getEffectiveUserSiteAuthorization: mocks.authorization,
  recordUserSiteLogin: vi.fn(),
}));
vi.mock("@/lib/password", () => ({ verifyPasswordHash: mocks.verify, verifyAbsentPassword: mocks.verifyAbsent }));
vi.mock("@/lib/site-auth/assurance", () => ({ beginSiteAuthenticationSession: mocks.begin }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn(), normalizeLogThrowable: vi.fn() }));

import { POST } from "./password-login";

function login(email: string, address?: string) {
  return POST(new NextRequest("https://acme.test/api/v1/auth/password/login", {
    method: "POST",
    headers: address ? { "x-forwarded-for": address } : {},
    body: JSON.stringify({ email, password: "long-enough-1" }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  mocks.settings.mockResolvedValue({ policy: null, methods: [{ methodKey: "password", enabled: true }] });
  mocks.getUser.mockResolvedValue(null);
});

describe("password login", () => {
  it("does the work of a password check for an address without an account", async () => {
    expect((await login("nobody@acme.test")).status).toBe(401);
    expect(mocks.verifyAbsent).toHaveBeenCalledWith("long-enough-1");
    expect(mocks.authorization).not.toHaveBeenCalled();
  });

  it("reads the authorization only after the password proved right", async () => {
    mocks.getUser.mockResolvedValue({ id: 5, siteIds: [1], passwordHash: "h", flags: 0 });
    mocks.verify.mockResolvedValue(false);
    expect((await login("a@acme.test")).status).toBe(401);
    expect(mocks.authorization).not.toHaveBeenCalled();
  });

  it("limits one client address across accounts", async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect((await login(`${attempt}@acme.test`, "203.0.113.5")).status).toBe(401);
    }
    expect((await login("another@acme.test", "203.0.113.5")).status).toBe(429);
  });

  it("says in a factor step it starts whether recovery codes count", async () => {
    mocks.getUser.mockResolvedValue({ id: 5, siteIds: [1], passwordHash: "h", flags: 0, emailNormalized: "a@acme.test" });
    mocks.verify.mockResolvedValue(true);
    mocks.authorization.mockResolvedValue({ enabled: true, coreRoleFlags: 0, roleClaims: [] });
    mocks.begin.mockResolvedValue({
      id: "s", secret: "s", deviceId: "d", expiresAt: new Date("2030-01-01T00:00:00Z"),
      authState: 2, workflowMethodKeys: ["totp"],
    });
    const body = await (await login("a@acme.test")).json();
    expect(body.workflow).toEqual({ state: "factor-challenge-required", methodKeys: ["totp"], recoveryCodes: false, next: "/" });
  });

  it("hands the settings it read to the session", async () => {
    mocks.getUser.mockResolvedValue({ id: 5, siteIds: [1], passwordHash: "h", flags: 0, emailNormalized: "a@acme.test" });
    mocks.verify.mockResolvedValue(true);
    mocks.authorization.mockResolvedValue({ enabled: true, coreRoleFlags: 0, roleClaims: [] });
    mocks.begin.mockRejectedValue(new Error("stop here"));
    await login("a@acme.test");
    expect(mocks.settings).toHaveBeenCalledOnce();
    expect(mocks.begin).toHaveBeenCalledWith(expect.objectContaining({
      settings: await mocks.settings.mock.results[0]!.value,
    }));
  });
});
