import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  identities: vi.fn(),
  user: vi.fn(),
  factors: vi.fn(),
  passkeys: vi.fn(),
  deleteFactor: vi.fn(),
  session: vi.fn(),
  revokeOthers: vi.fn(),
  log: vi.fn(),
  regenerate: vi.fn(),
  recoveryStatus: vi.fn(),
  policy: vi.fn(),
  sessions: vi.fn(),
  attemptLimit: vi.fn(),
  issuesCodes: vi.fn(),
  lock: vi.fn(),
  ownPassword: vi.fn(),
  unproven: vi.fn(),
  enrolled: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// The proof itself is `proof/enrollment-proof.pg.test.ts`'s.
vi.mock("@/lib/site-auth/enrollment-proof", () => ({ refusePhiEnrollmentWithoutProof: mocks.unproven }));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: () => null }));
vi.mock("@/lib/site-context", () => ({
  requireSiteFromExplicitKeyRequest: async () => ({
    site: { id: 7, key: "example", name: "Example", publicBaseUrl: "https://example.test" },
    error: null,
  }),
}));
vi.mock("@/lib/auth", () => ({ verifyCsrfRequest: () => true }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: mocks.log }));
vi.mock("@/db/site-auth", () => ({
  readSiteAuthSettings: mocks.settings,
  getSiteAuthPolicy: mocks.policy,
  getSiteAuthLimits: async () => ({ passwordMinLength: 10, recoveryCodes: mocks.issuesCodes() }),
  listUserAuthIdentities: mocks.identities,
  pickSiteAuthMethod: (
    methods: Array<{ methodKey: string; stage: string; enabled: boolean }>,
    methodKey: string,
    stage: string,
  ) => methods.find((method) => method.methodKey === methodKey && method.stage === stage) ?? null,
}));
vi.mock("@/db/user-accounts", () => ({ getUserAccountById: mocks.user }));
vi.mock("@/lib/db", () => ({ withTransaction: async (body: (client: object) => unknown) => body({}) }));
vi.mock("@/db/user-auth-identities", () => ({
  lockPhiAccountForSignInRemoval: mocks.lock,
  hasPhiOwnPasswordWithDb: mocks.ownPassword,
}));
vi.mock("@/db/user-auth-factors", () => ({
  PHI_AUTH_FACTOR_TYPES: { passkey: 1, totp: 2, recoveryCode: 3, emailCode: 4 },
  listConfirmedSecondFactorMethodKeys: mocks.enrolled,
  listUserAuthFactors: mocks.factors,
  deleteUserAuthFactor: mocks.deleteFactor,
  regenerateRecoveryCodes: mocks.regenerate,
  readRecoveryCodeStatus: mocks.recoveryStatus,
}));
vi.mock("@/db/user-passkeys", () => ({ listUserPasskeys: mocks.passkeys }));
vi.mock("@/db/user-sessions", () => ({
  getSessionFromRequest: mocks.session,
  revokeOtherUserSessionsForSite: mocks.revokeOthers,
  listLiveUserSessionsForSite: mocks.sessions,
}));
vi.mock("@/lib/site-auth/attempt-limit", () => ({
  RECOVERY_CODE_REGENERATIONS_PER_MINUTE: 5,
  checkAuthAttemptLimit: mocks.attemptLimit,
  tooManyAttemptsResponse: (retryAfter: number) => new Response(
    JSON.stringify({ code: "too_many_attempts" }),
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  ),
}));
import { DELETE as deleteFactor } from "./factors/[factorId]/route";
import { POST as revokeOthers } from "./sessions/revoke-others/route";
import { POST as regenerateCodes } from "./recovery-codes/regenerate/route";
import { GET as readSecurity } from "./security/route";

const ruled = (requirement: string, audienceFlags = 3, graceUntil: string | null = null) =>
  ({ recoveryPolicy: { recoveryCodes: true }, factorPolicy: { rules: [{ audienceFlags, requirement, interim: null, graceUntil }] } });
const requiredPolicy = ruled("second-factor");
const noPolicy = { recoveryPolicy: { recoveryCodes: true }, factorPolicy: { rules: [] } };
const emailMethod = { methodKey: "email-otp", stage: "second-factor", enabled: true };
const passwordMethod = { methodKey: "password", stage: "primary", enabled: true };
const githubProvider = { enabled: true, secretReference: "github", issuer: "https://github.com" };
const githubMethod = { methodKey: "github", stage: "primary", enabled: true, provider: githubProvider };

const factor = (id: string, type: number, confirmed = true) => ({
  id,
  type,
  label: null,
  confirmedAt: confirmed ? "2026-12-01T00:00:00.000Z" : null,
  createdAt: "2026-12-01T00:00:00.000Z",
  lastUsedAt: null,
});

function remove(factorId: string) {
  return deleteFactor(
    new NextRequest(`https://server.test/api/v1/auth/account/factors/${factorId}`, { method: "DELETE" }),
    { params: Promise.resolve({ factorId }) },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ id: "current-session", userId: 42, siteId: 7, coreRoleFlags: 0 });
  mocks.settings.mockResolvedValue({ policy: noPolicy, methods: [passwordMethod] });
  mocks.identities.mockResolvedValue([]);
  mocks.ownPassword.mockResolvedValue(true);
  mocks.user.mockResolvedValue({ id: 42, passwordHash: "hash" });
  mocks.factors.mockResolvedValue([]);
  mocks.passkeys.mockResolvedValue([]);
  mocks.deleteFactor.mockResolvedValue(true);
  mocks.policy.mockResolvedValue(noPolicy);
  mocks.sessions.mockResolvedValue([]);
  mocks.recoveryStatus.mockResolvedValue(null);
  mocks.attemptLimit.mockResolvedValue(null);
  mocks.issuesCodes.mockReturnValue(true);
  mocks.unproven.mockResolvedValue(null);
  mocks.enrolled.mockResolvedValue([]);
});

describe("DELETE account/factors/:id", () => {
  it("removes an unfinished TOTP enrollment even where a second factor is required", async () => {
    mocks.settings.mockResolvedValue({ policy: requiredPolicy, methods: [passwordMethod] });
    mocks.factors.mockResolvedValue([factor("pending", 2, false)]);
    const response = await remove("pending");
    expect(response.status).toBe(200);
    expect(mocks.deleteFactor).toHaveBeenCalledWith({ factorId: "pending", userId: 42, siteId: 7 }, expect.anything());
    expect(mocks.lock).toHaveBeenCalledWith(expect.anything(), 42);
  });

  it("refuses the last second factor where the Site requires one", async () => {
    mocks.settings.mockResolvedValue({ policy: requiredPolicy, methods: [passwordMethod] });
    mocks.factors.mockResolvedValue([factor("totp", 2), factor("recovery", 3)]);
    const response = await remove("totp");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "last_required_factor" });
    expect(mocks.deleteFactor).not.toHaveBeenCalled();
  });

  it("removes a TOTP while a passkey of the Site's host meets the requirement", async () => {
    mocks.settings.mockResolvedValue({ policy: requiredPolicy, methods: [passwordMethod] });
    mocks.factors.mockResolvedValue([factor("totp", 2), factor("passkey", 1)]);
    mocks.passkeys.mockResolvedValue([{ id: "passkey", rpId: "example.test" }]);
    expect((await remove("totp")).status).toBe(200);

    mocks.passkeys.mockResolvedValue([{ id: "passkey", rpId: "old.example.test" }]);
    expect((await remove("totp")).status).toBe(409);
  });

  it("refuses the last passkey of an account without a password or a provider the Site offers", async () => {
    mocks.ownPassword.mockResolvedValue(false);
    mocks.identities.mockResolvedValue([{ providerKey: "google", issuer: "https://accounts.google.com" }]);
    mocks.factors.mockResolvedValue([factor("passkey", 1)]);
    mocks.passkeys.mockResolvedValue([{ id: "passkey", rpId: "example.test" }]);
    const response = await remove("passkey");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "last_sign_in_method" });

    mocks.identities.mockResolvedValue([{ providerKey: "github", issuer: "https://github.com" }]);
    mocks.settings.mockResolvedValue({ policy: noPolicy, methods: [githubMethod] });
    expect((await remove("passkey")).status).toBe(200);
  });

  it("does not count a password still to be changed, or an identity of an issuer the Site does not ask for", async () => {
    mocks.factors.mockResolvedValue([factor("passkey", 1)]);
    mocks.passkeys.mockResolvedValue([{ id: "passkey", rpId: "example.test" }]);
    // The stored hash is there; the account may not sign in by it until it has set one of its own.
    mocks.ownPassword.mockResolvedValue(false);
    expect((await remove("passkey")).status).toBe(409);

    mocks.identities.mockResolvedValue([{ providerKey: "github", issuer: "https://github.example" }]);
    mocks.settings.mockResolvedValue({ policy: noPolicy, methods: [githubMethod] });
    expect((await remove("passkey")).status).toBe(409);
  });

  it("does not count a password the Site does not accept", async () => {
    mocks.settings.mockResolvedValue({ policy: noPolicy, methods: [{ ...passwordMethod, enabled: false }] });
    mocks.factors.mockResolvedValue([factor("passkey", 1)]);
    mocks.passkeys.mockResolvedValue([{ id: "passkey", rpId: "example.test" }]);
    expect((await remove("passkey")).status).toBe(409);
  });

  it("removes a passkey of an account that also has a password", async () => {
    mocks.factors.mockResolvedValue([factor("passkey", 1)]);
    mocks.passkeys.mockResolvedValue([{ id: "passkey", rpId: "example.test" }]);
    expect((await remove("passkey")).status).toBe(200);
  });

  it("removes the e-mail code like the others, and judges it by the level", async () => {
    mocks.settings.mockResolvedValue({ policy: noPolicy, methods: [passwordMethod, emailMethod] });
    mocks.factors.mockResolvedValue([factor("email", 4)]);
    expect((await remove("email")).status).toBe(200);

    mocks.settings.mockResolvedValue({ policy: requiredPolicy, methods: [passwordMethod, emailMethod] });
    expect((await remove("email")).status).toBe(409);

    mocks.factors.mockResolvedValue([factor("email", 4), factor("totp", 2)]);
    expect((await remove("totp")).status).toBe(200);
    mocks.settings.mockResolvedValue({ policy: ruled("strong-second-factor"), methods: [passwordMethod, emailMethod] });
    expect((await remove("totp")).status).toBe(409);
    expect((await remove("email")).status).toBe(200);
  });

  it("answers 404 for a factor that is not the account's, or a recovery code", async () => {
    mocks.factors.mockResolvedValue([factor("recovery", 3)]);
    expect((await remove("recovery")).status).toBe(404);
    expect((await remove("unknown")).status).toBe(404);
  });
});

describe("POST account/sessions/revoke-others", () => {
  it("ends every other session of the account on this Site and keeps the current one", async () => {
    mocks.revokeOthers.mockResolvedValue(3);
    const response = await revokeOthers(
      new NextRequest("https://server.test/api/v1/auth/account/sessions/revoke-others", { method: "POST" }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: 3 });
    expect(mocks.revokeOthers).toHaveBeenCalledWith({ userId: 42, siteId: 7, exceptSessionId: "current-session" });
  });

  it("requires a session", async () => {
    mocks.session.mockResolvedValue(null);
    const response = await revokeOthers(
      new NextRequest("https://server.test/api/v1/auth/account/sessions/revoke-others", { method: "POST" }),
    );
    expect(response.status).toBe(401);
    expect(mocks.revokeOthers).not.toHaveBeenCalled();
  });
});

describe("GET account/security", () => {
  it("names the second-factor methods the Site has switched on", async () => {
    mocks.settings.mockResolvedValue({
      policy: noPolicy,
      methods: [
        passwordMethod,
        { methodKey: "totp", stage: "second-factor", enabled: false },
        { methodKey: "passkey", stage: "second-factor", enabled: true },
      ],
    });
    const body = await (await readSecurity(new NextRequest("https://server.test/api/v1/auth/account/security"))).json();
    expect(body.secondFactorMethods).toEqual(["passkey"]);
  });

  it("answers what the rule asks of this account, without bits, and what its next sign-in asks", async () => {
    const methods = [passwordMethod, { methodKey: "totp", stage: "second-factor", enabled: true }, emailMethod];
    const read = async () =>
      (await readSecurity(new NextRequest("https://server.test/api/v1/auth/account/security"))).json();
    // A rule for staff alone asks this customer nothing.
    mocks.settings.mockResolvedValue({ policy: ruled("strong-second-factor", 1), methods });
    mocks.enrolled.mockResolvedValue(["email-otp"]);
    expect(await read()).toMatchObject({
      policy: { factor: { requirement: null, graceUntil: null } },
      secondFactorMethods: ["totp", "email-otp"],
      signInFactorMethods: ["email-otp"],
    });

    const date = "2027-02-01T00:00:00.000Z";
    mocks.settings.mockResolvedValue({ policy: ruled("strong-second-factor", 2, date), methods });
    mocks.enrolled.mockResolvedValue(["totp", "email-otp"]);
    expect(await read()).toMatchObject({
      policy: { factor: { requirement: "strong-second-factor", graceUntil: date } },
      signInFactorMethods: ["totp"],
    });
  });

  it("carries the recovery-code status, never the codes, and null without any", async () => {
    mocks.factors.mockResolvedValue([factor("totp", 2), factor("recovery", 3)]);
    mocks.recoveryStatus.mockResolvedValue({
      total: 10,
      remaining: 8,
      used: [{ position: 3, usedAt: "2026-12-02T00:00:00.000Z" }, { position: 7, usedAt: "2026-12-01T00:00:00.000Z" }],
    });
    const body = await (await readSecurity(new NextRequest("https://server.test/api/v1/auth/account/security"))).json();
    expect(body.recoveryCodes).toEqual({
      total: 10,
      remaining: 8,
      used: [{ position: 3, usedAt: "2026-12-02T00:00:00.000Z" }, { position: 7, usedAt: "2026-12-01T00:00:00.000Z" }],
    });
    expect(body.factors.map((entry: { id: string }) => entry.id)).toEqual(["totp"]);
    expect(mocks.recoveryStatus).toHaveBeenCalledWith(42, 7);

    mocks.recoveryStatus.mockResolvedValue(null);
    const none = await (await readSecurity(new NextRequest("https://server.test/api/v1/auth/account/security"))).json();
    expect(none.recoveryCodes).toBeNull();
  });
});

describe("POST account/recovery-codes/regenerate", () => {
  const regenerate = () => regenerateCodes(
    new NextRequest("https://server.test/api/v1/auth/account/recovery-codes/regenerate", { method: "POST" }),
  );

  it("is refused while the Site has recovery codes off", async () => {
    mocks.issuesCodes.mockReturnValue(false);
    const response = await regenerate();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "recovery_codes_disabled" });
    expect(mocks.regenerate).not.toHaveBeenCalled();
  });

  it("makes no codes without the proof", async () => {
    mocks.unproven.mockResolvedValue(new Response(JSON.stringify({ code: "proof_required" }), { status: 403 }));
    expect((await regenerate()).status).toBe(403);
    expect(mocks.regenerate).not.toHaveBeenCalled();
  });

  it("answers ten new codes in position order", async () => {
    const codes = Array.from({ length: 10 }, (_, index) => `AAAAA-0000${index}`);
    mocks.regenerate.mockResolvedValue(codes);
    const response = await regenerate();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ recoveryCodes: codes });
    expect(mocks.regenerate).toHaveBeenCalledWith({ userId: 42, siteId: 7 });
    expect(mocks.attemptLimit).toHaveBeenCalledWith(
      ["recovery-codes:current-session", "recovery-codes:7:42"],
      5,
    );
    expect(mocks.log).toHaveBeenCalledWith("info", "auth.recovery_codes.regenerated", expect.objectContaining({ userId: 42 }));
  });

  it("refuses a person without a second factor", async () => {
    mocks.regenerate.mockResolvedValue(null);
    const response = await regenerate();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "second_factor_required" });
  });

  it("requires a complete session and stops at the attempt limit", async () => {
    mocks.session.mockResolvedValue(null);
    expect((await regenerate()).status).toBe(401);
    expect(mocks.regenerate).not.toHaveBeenCalled();

    mocks.session.mockResolvedValue({ id: "current-session", userId: 42, siteId: 7, coreRoleFlags: 0 });
    mocks.attemptLimit.mockResolvedValue(30);
    const limited = await regenerate();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("30");
    expect(mocks.regenerate).not.toHaveBeenCalled();
  });
});
