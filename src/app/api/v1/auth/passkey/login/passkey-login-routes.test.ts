import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  options: vi.fn(),
  verify: vi.fn(),
  availability: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: () => null }));
vi.mock("@/lib/site-context", () => ({
  requireSiteFromExplicitKeyRequest: async () => ({
    site: { id: 7, key: "example", name: "Example", publicBaseUrl: "https://example.test", defaultLocale: "en" },
    error: null,
  }),
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/auth", () => ({ verifyCsrfRequest: () => true }));
vi.mock("@/lib/site-auth/passkey-responses", async () => {
  const { PasskeyError } = await import("@/lib/site-auth/passkeys");
  return {
    PASSKEY_METHOD_DISABLED_RESPONSE: { code: "method_disabled", error: "off" },
    PasskeyError,
    passkeyErrorResponse: (error: { code: string }) => Response.json({ code: error.code }, { status: 400 }),
    readSitePasskeyAvailability: mocks.availability,
  };
});
vi.mock("@/lib/site-auth/passkeys", () => ({
  PasskeyError: class PasskeyError extends Error {
    constructor(readonly code: string) { super(code); }
  },
  createPasskeyAuthenticationOptions: mocks.options,
  verifyPasskeyAuthentication: mocks.verify,
}));
vi.mock("@/db/sites", () => ({ getSiteRuntimeConfig: vi.fn() }));
vi.mock("@/db/user-accounts", () => ({ getUserAccountById: vi.fn() }));
vi.mock("@/db/user-site-memberships", () => ({
  getEffectiveUserSiteAuthorization: vi.fn(),
  recordUserSiteLogin: vi.fn(),
}));
vi.mock("@/lib/site-auth/assurance", () => ({ beginSiteAuthenticationSession: vi.fn() }));
vi.mock("@/lib/site-auth/workflow", () => ({ readAuthWorkflowStateName: () => "complete" }));

import { PASSKEY_SIGN_IN_OPTIONS_PER_MINUTE } from "@/lib/site-auth/attempt-limit";
import { PasskeyError } from "@/lib/site-auth/passkey-responses";
import { POST as loginOptions } from "./options/route";
import { POST as loginVerify } from "./verify/route";

const post = (path: string, address: string) => new NextRequest(`https://server.test/api/v1/auth/passkey/login/${path}`, {
  method: "POST",
  headers: { "x-forwarded-for": address, "content-type": "application/json" },
  body: JSON.stringify({ response: {} }),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.availability.mockResolvedValue({ signIn: true, secondFactor: true });
  mocks.options.mockResolvedValue({ challenge: "c" });
  mocks.verify.mockRejectedValue(new PasskeyError("credential_unknown"));
});

describe("passwordless sign-in is limited per client address", () => {
  it("refuses options past the allowance of one address with the usual 429, and serves another", async () => {
    const address = `198.51.100.${Math.floor(Math.random() * 200)}`;
    for (let attempt = 0; attempt < PASSKEY_SIGN_IN_OPTIONS_PER_MINUTE; attempt += 1) {
      expect((await loginOptions(post("options", address))).status).toBe(200);
    }
    const refused = await loginOptions(post("options", address));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toMatch(/^\d+$/u);
    expect(await refused.json()).toMatchObject({ code: "too_many_attempts" });
    expect(mocks.options).toHaveBeenCalledTimes(PASSKEY_SIGN_IN_OPTIONS_PER_MINUTE);
    expect((await loginOptions(post("options", "192.0.2.1"))).status).toBe(200);
  });

  it("refuses verification attempts past ten a minute from one address", async () => {
    const address = `198.51.100.${200 + Math.floor(Math.random() * 50)}`;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await loginVerify(post("verify", address))).status).not.toBe(429);
    }
    expect((await loginVerify(post("verify", address))).status).toBe(429);
    expect(mocks.verify).toHaveBeenCalledTimes(10);
  });
});
