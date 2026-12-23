import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(),
  setHash: vi.fn(),
  methods: vi.fn(),
  enrolled: vi.fn(),
  anyPasskey: vi.fn(),
  identities: vi.fn(),
  session: vi.fn(),
  verifyPasskey: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/site-auth/authenticated-site-user", () => ({
  requireCsrfCheckedSite: async () => ({ ok: true, site: { id: 1, key: "acme" } }),
}));
vi.mock("@/lib/site-auth/password-method", () => ({
  isSitePasswordMethodEnabled: async () => true,
  PASSWORD_METHOD_DISABLED_RESPONSE: {},
}));
vi.mock("@/db/site-auth", () => ({
  getSiteAuthLimits: async () => ({ passwordMinLength: 12, recoveryCodes: true }),
  readSiteAuthSettings: async () => ({ methods: mocks.methods() }),
  listUserAuthIdentities: mocks.identities,
  pickSiteAuthMethod: (methods: Array<{ methodKey: string; stage: string }>, key: string, stage: string) =>
    methods.find((method) => method.methodKey === key && method.stage === stage) ?? null,
}));
vi.mock("@/db/user-auth-factors", () => ({
  listConfirmedSecondFactorMethodKeys: mocks.enrolled,
  hasAccountPasskey: mocks.anyPasskey,
}));
vi.mock("@/db/user-sessions", () => ({ getSessionFromRequest: mocks.session, revokeUserSessions: vi.fn() }));
vi.mock("@/db/user-accounts", () => ({ updateUserAccountPasswordHash: mocks.setHash }));
vi.mock("@/db/user-password-reset-tokens", () => ({
  claimUserPasswordResetToken: mocks.claim,
  getUserPasswordResetTokenByRawToken: async () =>
    ({ id: 3, userId: 7, siteId: 1, expiresAt: "2999-01-01T00:00:00Z", consumedAt: null }),
}));
vi.mock("@/lib/site-auth/passkeys", () => ({ verifyPasskeyAuthentication: mocks.verifyPasskey }));
vi.mock("@/lib/site-auth/passkey-responses", () => ({
  PasskeyError: class PasskeyError extends Error { code = "verification_failed"; detail = null; },
  passkeyErrorResponse: () => new Response(JSON.stringify({ code: "verification_failed" }), { status: 400 }),
}));
vi.mock("@/lib/password", () => ({ hashPassword: async () => "hash" }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));

import { PasskeyError } from "@/lib/site-auth/passkey-responses";
import { POST } from "./password-reset-confirm";

function confirm(extra: Record<string, unknown> = {}, password = "a-long-password") {
  return POST(new NextRequest("https://acme.test/api/v1/auth/password/reset/confirm", {
    method: "POST",
    body: JSON.stringify({ token: "a".repeat(64), password, confirmPassword: password, ...extra }),
  }));
}

const session = (authMethodKeys: string[], userId = 7, ageMs = 0, authenticatedAgeMs = ageMs) => ({
  userId,
  authMethodKeys,
  createdAt: new Date(Date.now() - ageMs).toISOString(),
  authenticatedAt: new Date(Date.now() - authenticatedAgeMs).toISOString(),
});

const google = { methodKey: "google", stage: "primary", enabled: true };

/** A passkey on this Site, which is then also one on some Site. */
function passkeyHere() {
  mocks.anyPasskey.mockResolvedValue(true);
  mocks.enrolled.mockResolvedValue(["passkey"]);
}

describe("password reset confirm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.claim.mockResolvedValue(true);
    mocks.methods.mockReturnValue([]);
    mocks.enrolled.mockResolvedValue([]);
    mocks.anyPasskey.mockResolvedValue(false);
    mocks.identities.mockResolvedValue([]);
    mocks.session.mockResolvedValue(null);
  });

  it("sets the password of an account without any passkey on the link alone", async () => {
    expect((await confirm()).status).toBe(200);
    expect(mocks.setHash).toHaveBeenCalledOnce();
  });

  it("sets the first password of a provider-only account without a passkey on the link alone", async () => {
    mocks.methods.mockReturnValue([google]);
    mocks.identities.mockResolvedValue([{ providerKey: "google" }]);
    expect((await confirm()).status).toBe(200);
  });

  it("holds the Site's minimum length", async () => {
    const response = await confirm({}, "elevenchars");
    expect(await response.json()).toEqual({ code: "password_too_short", error: "Use at least 12 characters." });
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("asks a passkey account for a proof and leaves the link open", async () => {
    passkeyHere();
    for (const other of [null, session(["password", "totp"]), session(["google"], 8), session(["google"], 7, 3_600_000)]) {
      mocks.session.mockResolvedValue(other);
      const response = await confirm();
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "proof_required" });
    }
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.setHash).not.toHaveBeenCalled();
  });

  it("does not count an old sign-in that a changed policy re-stamped", async () => {
    passkeyHere();
    mocks.session.mockResolvedValue(session(["google"], 7, 3 * 24 * 3_600_000, 0));
    expect((await confirm()).status).toBe(403);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("refuses the mail alone on a Site without the passkey, and names no Site", async () => {
    mocks.anyPasskey.mockResolvedValue(true);
    const response = await confirm();
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.code).toBe("proof_unavailable");
    expect(body.error).not.toContain("acme");
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.setHash).not.toHaveBeenCalled();
  });

  it("asks for a provider linked on that Site, and takes it once presented", async () => {
    mocks.anyPasskey.mockResolvedValue(true);
    mocks.methods.mockReturnValue([google]);
    mocks.identities.mockResolvedValue([{ providerKey: "google" }]);
    expect(await (await confirm()).json()).toMatchObject({ code: "proof_required" });
    mocks.session.mockResolvedValue(session(["google"]));
    expect((await confirm()).status).toBe(200);
  });

  it("takes a recent sign-in with a linked provider or a passkey as proof", async () => {
    passkeyHere();
    for (const keys of [["google"], ["passkey"]]) {
      mocks.session.mockResolvedValue(session(keys));
      expect((await confirm()).status).toBe(200);
    }
  });

  it("takes a passkey assertion for this account, and refuses a bad one", async () => {
    passkeyHere();
    expect((await confirm({ passkey: { id: "x" } })).status).toBe(200);
    expect(mocks.verifyPasskey).toHaveBeenCalledWith(expect.objectContaining({ ceremony: "password-reset", userId: 7 }));
    mocks.claim.mockClear();
    mocks.verifyPasskey.mockRejectedValue(new PasskeyError("verification_failed"));
    expect((await confirm({ passkey: { id: "x" } })).status).toBe(400);
    expect(mocks.claim).not.toHaveBeenCalled();
  });
});
