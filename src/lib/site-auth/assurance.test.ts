import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  policy: vi.fn(),
  method: vi.fn(),
  enrolled: vi.fn(),
  createSession: vi.fn(),
  updateSession: vi.fn(),
  sessionFromRequest: vi.fn(),
  revokeSession: vi.fn(),
  revokeDevice: vi.fn(),
  log: vi.fn(),
}));

// Policy and methods come from one read; the fixtures keep stating them apart.
vi.mock("@/db/site-auth", () => ({
  getSiteAuthPolicy: mocks.policy,
  readSiteAuthSettings: async () => {
    const policy = await mocks.policy();
    return { policy: policy && { sessionPolicy: { lifetimeDays: 30 }, ...policy }, methods: [] };
  },
  pickSiteAuthMethod: (_methods: unknown, methodKey: string) => mocks.method(methodKey),
}));
vi.mock("@/db/user-auth-factors", () => ({
  listConfirmedSecondFactorMethodKeys: mocks.enrolled,
}));
vi.mock("@/db/user-sessions", () => ({
  createUserSession: mocks.createSession,
  getSessionFromRequest: mocks.sessionFromRequest,
  revokeUserSessionForSite: mocks.revokeSession,
  revokeOtherDeviceSessions: mocks.revokeDevice,
  updateUserSessionAuthState: mocks.updateSession,
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: mocks.log }));

import { NextRequest } from "next/server";

import {
  beginSiteAuthenticationSession,
  completeSiteAuthenticationSession,
  reevaluateCompleteSession,
  resolveRequiredSessionState,
  resolveWorkflowMethodKeys,
  siteFactorPolicyRequiresSecondFactor,
} from "./assurance";
import { PHI_AUTH_FACTOR_AUDIENCE, PHI_AUTH_SESSION_STATES } from "./contracts";

const requiredPolicy = {
  revision: 4,
  factorPolicy: {
    requirement: "second-factor",
    graceUntil: null,
    // Staff and customers.
    audienceFlags: 3,
  },
};

beforeEach(() => {
  mocks.policy.mockReset().mockResolvedValue(requiredPolicy);
  // The authenticator app is on as a second factor, passkeys are not, unless a test says otherwise.
  mocks.method.mockReset().mockImplementation((methodKey: string) =>
    methodKey === "totp" ? { enabled: true } : null);
  mocks.enrolled.mockReset().mockResolvedValue([]);
  mocks.createSession.mockReset().mockResolvedValue({
    id: "session-id",
    secret: "secret",
    expiresAt: new Date("2030-01-01T00:00:00Z"),
  });
  mocks.updateSession.mockReset();
  mocks.sessionFromRequest.mockReset().mockResolvedValue(null);
  mocks.revokeSession.mockReset().mockResolvedValue(true);
  mocks.revokeDevice.mockReset().mockResolvedValue(0);
  mocks.log.mockReset();
});

const loginRequest = () => new NextRequest("https://server.test/api/v1/auth/login", { method: "POST" });

describe("Site authentication assurance", () => {
  it("requires enrollment on login when the required TOTP factor is missing", async () => {
    const result = await resolveRequiredSessionState({
      siteId: 7,
      userId: 42,
      coreRoleFlags: 0,
      authMethodKeys: ["password"],
      login: true,
    });

    expect(result).toEqual({
      state: PHI_AUTH_SESSION_STATES.factorEnrollmentRequired,
      policyRevision: 4,
      deferred: false,
      methodKeys: ["totp"],
    });
  });

  it("requires a challenge when a confirmed TOTP factor exists", async () => {
    mocks.enrolled.mockResolvedValue(["totp"]);

    const result = await resolveRequiredSessionState({
      siteId: 7,
      userId: 42,
      coreRoleFlags: 0,
      authMethodKeys: ["google"],
      login: true,
    });

    expect(result.state).toBe(PHI_AUTH_SESSION_STATES.factorChallengeRequired);
  });

  it("creates a restricted session without Area assurance before enrollment", async () => {
    const session = await beginSiteAuthenticationSession({
      request: loginRequest(),
      userId: 42,
      siteId: 7,
      coreRoleFlags: 0,
      authMethodKeys: ["password"],
      nextPath: "/admin",
    });

    expect(session.authState).toBe(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired);
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
      assuranceLevel: 0,
      authState: PHI_AUTH_SESSION_STATES.factorEnrollmentRequired,
      authPolicyRevision: 4,
      nextPath: "/admin",
    }));
  });

  it("gives the session the Site's lifetime", async () => {
    await beginSiteAuthenticationSession({
      request: loginRequest(), userId: 1, siteId: 7, coreRoleFlags: 0, authMethodKeys: ["password"], nextPath: "/",
    });
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ lifetimeDays: 30 }));
  });

  it("revokes the session the browser arrived with, once the new one exists", async () => {
    const request = loginRequest();
    mocks.sessionFromRequest.mockResolvedValue({ id: "previous-session", userId: 9 });

    await beginSiteAuthenticationSession({
      request,
      userId: 42,
      siteId: 7,
      coreRoleFlags: 0,
      authMethodKeys: ["password"],
      nextPath: "/",
    });

    // Only a cookie for this Site whose secret verifies names a session, whichever state it is in.
    expect(mocks.sessionFromRequest).toHaveBeenCalledWith(request, 7, {
      allowDisabled: true,
      allowIncomplete: true,
      allowPasswordChangeRequired: true,
    });
    expect(mocks.revokeSession).toHaveBeenCalledWith({
      sessionId: "previous-session",
      userId: 9,
      siteId: 7,
    });
    expect(mocks.createSession.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.revokeSession.mock.invocationCallOrder[0]!);
  });

  it("revokes nothing when the browser carries no session for this Site", async () => {
    await beginSiteAuthenticationSession({
      request: loginRequest(),
      userId: 42,
      siteId: 7,
      coreRoleFlags: 0,
      authMethodKeys: ["password"],
      nextPath: "/",
    });
    expect(mocks.revokeSession).not.toHaveBeenCalled();
  });

  it("asks the audience the policy names: staff with a Core role, customers without", () => {
    const staff = { requirement: "second-factor" as const, audienceFlags: PHI_AUTH_FACTOR_AUDIENCE.staff };
    const customers = { requirement: "second-factor" as const, audienceFlags: PHI_AUTH_FACTOR_AUDIENCE.customers };
    expect(siteFactorPolicyRequiresSecondFactor(staff, 0b0100)).toBe(true);
    expect(siteFactorPolicyRequiresSecondFactor(staff, 0)).toBe(false);
    expect(siteFactorPolicyRequiresSecondFactor(customers, 0)).toBe(true);
    expect(siteFactorPolicyRequiresSecondFactor(customers, 0b0001)).toBe(false);
    expect(siteFactorPolicyRequiresSecondFactor({ requirement: "second-factor", audienceFlags: 0 }, 0)).toBe(false);
    expect(siteFactorPolicyRequiresSecondFactor({ requirement: null, audienceFlags: 3 }, 0b0100)).toBe(false);
  });

  it("does not interrupt an existing session without a deadline", async () => {
    const result = await resolveRequiredSessionState({
      siteId: 7,
      userId: 42,
      coreRoleFlags: 0,
      authMethodKeys: ["password"],
      login: false,
    });

    expect(result.state).toBe(PHI_AUTH_SESSION_STATES.complete);
  });

  it("lets a sign-in under a running deadline complete, and asks its session again", async () => {
    mocks.policy.mockResolvedValue({
      ...requiredPolicy,
      factorPolicy: { ...requiredPolicy.factorPolicy, graceUntil: new Date(Date.now() + 86_400_000).toISOString() },
    });
    const session = await beginSiteAuthenticationSession({
      request: loginRequest(),
      userId: 42,
      siteId: 7,
      coreRoleFlags: 0,
      authMethodKeys: ["password"],
      nextPath: "/",
    });

    expect(session.authState).toBe(PHI_AUTH_SESSION_STATES.complete);
    // `0` is older than every revision: the session is looked at again once the deadline has passed.
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
      authState: PHI_AUTH_SESSION_STATES.complete,
      authPolicyRevision: 0,
    }));
  });

  it("asks a sign-in for the factor at once where the deadline is today or past", async () => {
    mocks.policy.mockResolvedValue({
      ...requiredPolicy,
      factorPolicy: { ...requiredPolicy.factorPolicy, graceUntil: new Date(Date.now() - 1_000).toISOString() },
    });
    const result = await resolveRequiredSessionState({
      siteId: 7,
      userId: 42,
      coreRoleFlags: 0,
      authMethodKeys: ["password"],
      login: true,
    });

    expect(result.state).toBe(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired);
  });

  it("keeps a session under a running grace deadline stale, to ask it again once passed", async () => {
    const stale = {
      sessionId: "session-id", siteId: 7, userId: 42, coreRoleFlags: 0,
      authMethodKeys: ["password"], authPolicyRevision: 3,
    };
    mocks.policy.mockResolvedValue({
      ...requiredPolicy,
      factorPolicy: { ...requiredPolicy.factorPolicy,
        graceUntil: new Date(Date.now() + 86_400_000).toISOString() },
    });
    expect(await reevaluateCompleteSession(stale)).toBe(PHI_AUTH_SESSION_STATES.complete);
    // The revision is not recorded: recording it is what made the deadline unreachable.
    expect(mocks.updateSession).not.toHaveBeenCalled();

    mocks.policy.mockResolvedValue({
      ...requiredPolicy,
      factorPolicy: { ...requiredPolicy.factorPolicy,
        graceUntil: new Date(Date.now() - 1_000).toISOString() },
    });
    expect(await reevaluateCompleteSession(stale))
      .toBe(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired);
    expect(mocks.updateSession).toHaveBeenCalledWith(expect.objectContaining({
      authState: PHI_AUTH_SESSION_STATES.factorEnrollmentRequired,
      authPolicyRevision: 4,
    }));
  });

  it("records the revision without a deadline, which an existing session never meets", async () => {
    await reevaluateCompleteSession({
      sessionId: "session-id", siteId: 7, userId: 42, coreRoleFlags: 0,
      authMethodKeys: ["password"], authPolicyRevision: 3,
    });
    expect(mocks.updateSession).toHaveBeenCalledWith(expect.objectContaining({ authPolicyRevision: 4 }));
  });

  it("reads the Site's auth settings once for a reevaluation", async () => {
    mocks.policy.mockResolvedValue({
      ...requiredPolicy,
      factorPolicy: { ...requiredPolicy.factorPolicy, graceUntil: new Date(Date.now() - 1_000).toISOString() },
    });
    await reevaluateCompleteSession({
      sessionId: "session-id", siteId: 7, userId: 42, coreRoleFlags: 0,
      authMethodKeys: ["password"], authPolicyRevision: 3,
    });
    // Policy and the factor method live in one row; the reevaluation and the state it resolves share
    // the read instead of each asking for it.
    expect(mocks.policy).toHaveBeenCalledTimes(1);
  });
});

describe("a second factor, either kind", () => {
  const resolve = (authMethodKeys: string[], login = true) => resolveRequiredSessionState({
    siteId: 7,
    userId: 42,
    coreRoleFlags: 0,
    authMethodKeys,
    login,
  });
  const bothEnabled = () => mocks.method.mockImplementation((methodKey: string) =>
    methodKey === "totp" || methodKey === "passkey" ? { enabled: true } : null);

  beforeEach(() => {
    mocks.policy.mockResolvedValue({
      ...requiredPolicy,
      factorPolicy: { ...requiredPolicy.factorPolicy, graceUntil: new Date(Date.now() - 1_000).toISOString() },
    });
  });

  it("is met by a session signed in with a passkey alone", async () => {
    for (const keys of [["passkey"], ["password", "passkey"], ["password", "totp"], ["google", "recovery-code"]]) {
      const result = await resolve(keys);
      expect(result.state).toBe(PHI_AUTH_SESSION_STATES.complete);
      expect(result.methodKeys).toEqual([]);
    }
    expect(mocks.enrolled).not.toHaveBeenCalled();
  });

  it("is not met by a password or a provider sign-in alone", async () => {
    expect((await resolve(["password"])).state).toBe(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired);
    expect((await resolve(["github"])).state).toBe(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired);
  });

  it("challenges with a passkey where the person has only a passkey", async () => {
    bothEnabled();
    mocks.enrolled.mockResolvedValue(["passkey"]);
    expect(await resolve(["password"])).toMatchObject({
      state: PHI_AUTH_SESSION_STATES.factorChallengeRequired,
      methodKeys: ["passkey"],
    });
  });

  it("offers both methods in a challenge where the person has both", async () => {
    bothEnabled();
    mocks.enrolled.mockResolvedValue(["totp", "passkey"]);
    expect(await resolve(["password"])).toMatchObject({
      state: PHI_AUTH_SESSION_STATES.factorChallengeRequired,
      methodKeys: ["totp", "passkey"],
    });
  });

  it("offers every enabled method for enrollment", async () => {
    bothEnabled();
    expect(await resolve(["password"])).toMatchObject({
      state: PHI_AUTH_SESSION_STATES.factorEnrollmentRequired,
      methodKeys: ["totp", "passkey"],
    });
  });

  it("does not challenge with a passkey the Site does not accept as a second factor", async () => {
    mocks.enrolled.mockResolvedValue(["passkey"]);
    expect(await resolve(["password"])).toMatchObject({
      state: PHI_AUTH_SESSION_STATES.factorEnrollmentRequired,
      methodKeys: ["totp"],
    });
  });

  it("fails closed when no second-factor method is enabled", async () => {
    mocks.method.mockReturnValue(null);
    await expect(resolve(["password"])).rejects.toThrow("AUTH_REQUIRED_FACTOR_UNAVAILABLE");
  });

  it("starts a passkey sign-in complete and at the second-factor assurance level", async () => {
    const session = await beginSiteAuthenticationSession({
      request: loginRequest(),
      userId: 42,
      siteId: 7,
      coreRoleFlags: 0,
      authMethodKeys: ["passkey"],
      nextPath: "/",
    });
    expect(session.authState).toBe(PHI_AUTH_SESSION_STATES.complete);
    expect(session.workflowMethodKeys).toEqual([]);
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({
      assuranceLevel: 2,
      authMethodKeys: ["passkey"],
    }));
  });

  it("names the methods of a waiting workflow afresh", async () => {
    bothEnabled();
    mocks.enrolled.mockResolvedValue(["passkey"]);
    const read = (authState: 1 | 2 | 3) => resolveWorkflowMethodKeys({ siteId: 7, userId: 42, authState });
    expect(await read(PHI_AUTH_SESSION_STATES.factorChallengeRequired)).toEqual(["passkey"]);
    expect(await read(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired)).toEqual(["totp", "passkey"]);
    expect(await read(PHI_AUTH_SESSION_STATES.complete)).toEqual([]);
  });
});

describe("one session per browser", () => {
  const device = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const signIn = (cookie?: string) => beginSiteAuthenticationSession({
    request: new NextRequest("https://server.test/api/v1/auth/login", {
      method: "POST",
      ...(cookie ? { headers: { cookie } } : {}),
    }),
    userId: 42,
    siteId: 7,
    coreRoleFlags: 0,
    authMethodKeys: ["password"],
    nextPath: "/",
  });

  beforeEach(() => {
    // No factor policy: every sign-in here is complete at once.
    mocks.policy.mockResolvedValue(null);
  });

  it("records the device id the browser carries and hands it back for the cookie", async () => {
    const session = await signIn(`phis_device=${device.toUpperCase()}`);
    expect(mocks.createSession).toHaveBeenCalledWith(expect.objectContaining({ deviceId: device }));
    expect(session.deviceId).toBe(device);
  });

  it("gives a browser without one, or with one that is not a UUID, a new random id", async () => {
    const fresh = await signIn();
    const malformed = await signIn("phis_device=user%40example.test");
    for (const session of [fresh, malformed]) {
      expect(session.deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    expect(fresh.deviceId).not.toBe(malformed.deviceId);
    expect(mocks.createSession).toHaveBeenNthCalledWith(2, expect.objectContaining({ deviceId: malformed.deviceId }));
  });

  it("revokes the browser's other sessions once the new complete one exists", async () => {
    mocks.revokeDevice.mockResolvedValue(2);
    await signIn(`phis_device=${device}`);
    expect(mocks.revokeDevice).toHaveBeenCalledWith("session-id");
    expect(mocks.createSession.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.revokeDevice.mock.invocationCallOrder[0]!);
    expect(mocks.log).toHaveBeenCalledWith("info", "auth.session.device_superseded", expect.objectContaining({
      userId: 42,
      meta: { siteId: 7, revoked: 2 },
    }));
  });

  it("logs nothing when there was nothing to revoke", async () => {
    await signIn(`phis_device=${device}`);
    expect(mocks.revokeDevice).toHaveBeenCalledTimes(1);
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it("revokes nothing while the session waits for its second factor", async () => {
    mocks.policy.mockResolvedValue(requiredPolicy);
    const session = await signIn(`phis_device=${device}`);
    expect(session.authState).toBe(PHI_AUTH_SESSION_STATES.factorEnrollmentRequired);
    expect(mocks.revokeDevice).not.toHaveBeenCalled();
  });

  it("revokes the browser's other sessions when the factor workflow completes", async () => {
    mocks.policy.mockResolvedValue(requiredPolicy);
    await completeSiteAuthenticationSession({
      sessionId: "waiting-session",
      siteId: 7,
      userId: 42,
      coreRoleFlags: 0,
      authMethodKeys: ["password"],
      completedMethodKey: "totp",
    });
    expect(mocks.revokeDevice).toHaveBeenCalledWith("waiting-session");
    expect(mocks.updateSession.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.revokeDevice.mock.invocationCallOrder[0]!);
  });
});

describe("a factor set up without the Site requiring one", () => {
  const resolve = (login: boolean, authMethodKeys = ["password"]) => resolveRequiredSessionState({
    siteId: 7,
    userId: 42,
    coreRoleFlags: 0,
    authMethodKeys,
    login,
  });

  beforeEach(() => {
    mocks.policy.mockResolvedValue({
      ...requiredPolicy,
      factorPolicy: { ...requiredPolicy.factorPolicy, requirement: null },
    });
    mocks.enrolled.mockResolvedValue(["totp"]);
  });

  it("is challenged at sign-in", async () => {
    expect(await resolve(true)).toEqual({
      state: PHI_AUTH_SESSION_STATES.factorChallengeRequired,
      policyRevision: 4,
      deferred: false,
      methodKeys: ["totp"],
    });
  });

  it("is challenged under a running deadline too", async () => {
    mocks.policy.mockResolvedValue({
      ...requiredPolicy,
      factorPolicy: { ...requiredPolicy.factorPolicy, graceUntil: new Date(Date.now() + 86_400_000).toISOString() },
    });
    expect((await resolve(true)).state).toBe(PHI_AUTH_SESSION_STATES.factorChallengeRequired);
  });

  it("leaves a running session and a sign-in that carried a factor alone", async () => {
    expect((await resolve(false)).state).toBe(PHI_AUTH_SESSION_STATES.complete);
    expect((await resolve(true, ["passkey"])).state).toBe(PHI_AUTH_SESSION_STATES.complete);
  });

  it("asks nothing where the person has no factor of an enabled method", async () => {
    mocks.enrolled.mockResolvedValue(["passkey"]);
    expect((await resolve(true)).state).toBe(PHI_AUTH_SESSION_STATES.complete);
  });
});
