import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

import { resetRateLimitsForTest } from "@/lib/rate-limit";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  enrolled: vi.fn(),
  verifyTotp: vi.fn(),
  createPending: vi.fn(),
  confirmPending: vi.fn(),
  verifyRegistration: vi.fn(),
  revokePending: vi.fn(),
  lapsed: vi.fn(),
  methods: [] as Array<{ methodKey: string; stage: string; enabled: boolean }>,
}));

// The limit notice is queued after the answer, which needs a request scope this test has none of.
vi.mock("next/server", async (actual) => ({ ...(await actual<typeof import("next/server")>()), after: vi.fn() }));
vi.mock("@/lib/config", () => ({ getPhisConfigSync: () => ({}) }));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: () => null }));
vi.mock("@/lib/site-context", () => ({
  requireSiteFromExplicitKeyRequest: async () => ({
    site: { id: 7, key: "example", name: "Example", publicBaseUrl: "https://example.test" },
    error: null,
  }),
}));
vi.mock("@/lib/auth", () => ({ verifyCsrfRequest: () => true }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/db/site-auth", () => ({
  readSiteAuthSettings: async () => ({
    policy: null,
    methods: mocks.methods,
  }),
  getSiteAuthPolicy: vi.fn(),
  pickSiteAuthMethod: (
    methods: Array<{ methodKey: string; stage: string }>,
    methodKey: string,
    stage: string,
  ) => methods.find((method) => method.methodKey === methodKey && method.stage === stage) ?? null,
}));
vi.mock("@/db/user-sessions", () => ({
  getSessionFromRequest: mocks.session,
  hasLapsedSignInFromRequest: mocks.lapsed,
  revokeOtherPendingUserSessionsForSite: mocks.revokePending,
}));
vi.mock("@/db/user-accounts", () => ({ getUserAccountById: async () => ({ emailNormalized: "a@example.test" }) }));
vi.mock("@/db/user-auth-factors", () => ({
  listConfirmedSecondFactorMethodKeys: mocks.enrolled,
  verifyConfirmedTotpFactor: mocks.verifyTotp,
  consumeRecoveryCode: vi.fn(),
  createPendingTotpFactor: mocks.createPending,
  confirmPendingTotpFactor: mocks.confirmPending,
}));
vi.mock("@/lib/site-auth/passkeys", () => ({
  normalizePasskeyLabel: (label: string) => label,
  verifyPasskeyRegistration: mocks.verifyRegistration,
}));
vi.mock("@/lib/site-auth/passkey-responses", () => ({
  PASSKEY_METHOD_DISABLED_RESPONSE: {},
  PasskeyError: class extends Error {},
  passkeyErrorResponse: vi.fn(),
}));
vi.mock("@/lib/site-auth/workflow", () => ({
  createCompletedAuthWorkflowResponse: async () => NextResponse.json({ complete: true }),
}));

import { POST as registerPasskey } from "../account/passkeys/register/verify/route";
import { POST as confirmTotp } from "./totp/confirm/route";
import { POST as enrollTotp } from "./totp/enroll/route";
import { POST as verify } from "./verify/route";
import { GET as readWorkflow } from "./route";

const request = () =>
  new NextRequest("https://server.test/api", { method: "POST", body: JSON.stringify({ methodKey: "totp", code: "000000" }) });

// A sign-in of a moment ago that never was complete: it enrolls without proof.
const session = (authState: number, id = "session") =>
  ({
    id, userId: 42, siteId: 7, authState, assuranceLevel: 0, coreRoleFlags: 0, authMethodKeys: ["password"],
    createdAt: new Date().toISOString(),
  });

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  mocks.methods.splice(0, mocks.methods.length,
    { methodKey: "totp", stage: "second-factor", enabled: true },
    { methodKey: "passkey", stage: "second-factor", enabled: true },
  );
  mocks.enrolled.mockResolvedValue([]);
  mocks.verifyTotp.mockResolvedValue(false);
  mocks.createPending.mockResolvedValue({ id: "factor", manualKey: "KEY" });
  mocks.confirmPending.mockResolvedValue({ factorId: "factor", recoveryCodes: [] });
  mocks.verifyRegistration.mockResolvedValue({ passkey: { id: "passkey" }, recoveryCodes: null });
});

describe("TOTP switched off", () => {
  const off = () => mocks.methods.splice(0, 1);

  it("takes no TOTP code", async () => {
    off();
    mocks.enrolled.mockResolvedValue(["totp"]);
    mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorChallengeRequired));
    expect((await verify(request())).status).toBe(403);
    expect(mocks.verifyTotp).not.toHaveBeenCalled();
  });

  it("enrolls none from a waiting sign-in", async () => {
    off();
    mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired));
    expect((await enrollTotp(request())).status).toBe(403);
    expect(mocks.createPending).not.toHaveBeenCalled();
  });
});

describe("a confirmed factor", () => {
  it.each([["totp/confirm", confirmTotp], ["passkeys/register/verify", registerPasskey]] as const)(
    "%s ends the other waiting sign-ins of the account",
    async (_name, route) => {
      mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.complete));
      await route(request());
      expect(mocks.revokePending).toHaveBeenCalledWith({ userId: 42, siteId: 7, exceptSessionId: "session" });
    },
  );
});

describe("second-factor attempts", () => {
  it("counts for the account, so a new session brings no new guesses", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorChallengeRequired, `s${attempt}`));
      expect((await verify(request())).status).toBe(400);
    }
    mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorChallengeRequired, "fresh"));
    expect((await verify(request())).status).toBe(429);
    expect(mocks.verifyTotp).toHaveBeenCalledTimes(10);
  });

  it("has an hour's budget beside the minute's", async () => {
    vi.useFakeTimers();
    try {
      mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorChallengeRequired));
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (attempt % 10 === 0) vi.advanceTimersByTime(61_000);
        expect((await verify(request())).status).toBe(400);
      }
      vi.advanceTimersByTime(61_000);
      expect((await verify(request())).status).toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("enrolling from a sign-in that waits", () => {
  const routes = [
    ["totp/enroll", enrollTotp, 409],
    ["totp/confirm", confirmTotp, 409],
    ["passkeys/register/verify", registerPasskey, 401],
  ] as const;

  it.each(routes)("%s works while the account has no factor", async (_name, route) => {
    mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired));
    expect((await route(request())).status).toBe(200);
  });

  it.each(routes)("%s is refused once the account has a factor", async (_name, route, status) => {
    mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired));
    mocks.enrolled.mockResolvedValue(["totp"]);
    expect((await route(request())).status).toBe(status);
    expect(mocks.createPending).not.toHaveBeenCalled();
    expect(mocks.confirmPending).not.toHaveBeenCalled();
    expect(mocks.verifyRegistration).not.toHaveBeenCalled();
  });

  it.each(routes)("%s is refused for a session in a factor challenge", async (_name, route, status) => {
    mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorChallengeRequired));
    expect((await route(request())).status).toBe(status);
    expect(mocks.confirmPending).not.toHaveBeenCalled();
  });
});

describe("the method a code answers", () => {
  it("is named, and one Core does not know is refused", async () => {
    mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorChallengeRequired));
    for (const methodKey of [undefined, "sms-otp", "passkey"]) {
      const response = await verify(new NextRequest("https://server.test/api", {
        method: "POST",
        body: JSON.stringify({ methodKey, code: "000000" }),
      }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "unknown_method" });
    }
    expect(mocks.verifyTotp).not.toHaveBeenCalled();
  });

  it("takes no e-mail code where the Site has it off, or beside an authenticator app", async () => {
    const answer = () => verify(new NextRequest("https://server.test/api", {
      method: "POST",
      body: JSON.stringify({ methodKey: "email-otp", code: "000000" }),
    }));
    mocks.session.mockResolvedValue(session(PHI_AUTH_SESSION_STATES.factorChallengeRequired));
    mocks.enrolled.mockResolvedValue(["email-otp"]);
    expect((await answer()).status).toBe(403);

    mocks.methods.push({ methodKey: "email-otp", stage: "second-factor", enabled: true });
    mocks.enrolled.mockResolvedValue(["totp", "email-otp"]);
    const beside = await answer();
    expect(beside.status).toBe(409);
    expect(await beside.json()).toMatchObject({ code: "email_code_not_available" });
  });
});

describe("GET workflow without a session", () => {
  const read = () => readWorkflow(new NextRequest("https://server.test/api/v1/auth/workflow"));

  it("says a sign-in lapsed only where the request carries that sign-in", async () => {
    mocks.session.mockResolvedValue(null);
    mocks.lapsed.mockResolvedValue(false);
    const visitor = await read();
    expect(visitor.status).toBe(401);
    expect(await visitor.json()).toEqual({ authenticated: false });

    mocks.lapsed.mockResolvedValue(true);
    const lapsed = await read();
    expect(lapsed.status).toBe(401);
    expect(await lapsed.json()).toEqual({ authenticated: false, code: "sign_in_lapsed" });
  });
});
