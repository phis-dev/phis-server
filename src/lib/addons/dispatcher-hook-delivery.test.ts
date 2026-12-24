import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

const fixture = vi.hoisted(() => {
  const state = {
    verificationMode: "verified" as "verified" | "rejected" | "unavailable" | "duplicate",
    claimOnVerify: true,
    /** `deliveryRetry: "onFailure"`: claims go through the attempt store below. */
    retry: false,
    claim: null as null | { deliveryId: string; receivedAt: string },
    releases: [] as Array<[string, string, string]>,
    attempt: null as null | { state: "running" | "failed" | "completed"; token: string | null; site: number; body: string },
    attemptTokens: 0,
    settles: [] as Array<{ token: string; settlement: string; held: boolean }>,
    renewals: [] as Array<{ token: string; leaseMs: number; held: boolean }>,
    requestSite: 3,
    requestBody: "{}",
    releaseFails: false,
    loadFails: false,
    mismatch: false,
    missingHandler: false,
    starts: 0,
    handler: null as (() => unknown) | null,
  };
  const addonId = "@acme/github";
  const manifest = {
    addonId,
    secrets: [{ name: "webhook-secret", scope: "site" }],
    hooks: [{
      id: "webhook",
      method: "POST",
      path: "push",
      handler: "push",
      bodyLimitBytes: 1024,
      siteScoped: true,
      timeoutMs: 25,
      verification: { secret: "webhook-secret", header: "x-signature", deliveryIdHeader: "x-delivery-id" },
    }],
    apiRoutes: [],
    requestContext: [],
  };
  const entry = {
    flags: 1,
    manifest,
    manifestDigest: "test-digest",
    async load() {
      if (state.loadFails) throw new Error("runtime load failed");
      const hookHandlers = state.missingHandler
        ? {}
        : { push: () => { state.starts += 1; return state.handler?.(); } };
      return { phisAddon: { manifest, hookHandlers } };
    },
  };
  return { addonId, entry, manifest, state };
});

const { state } = fixture;

vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({ [fixture.addonId]: fixture.entry }),
  isPhisAddonRuntimeManifestCurrent: () => !state.mismatch,
  readPhisAddonServability: () => "ok",
}));
vi.mock("@/lib/addons/registry-state", () => ({ verifyPhisAddonRegistryState: async () => "ready" }));
vi.mock("@/lib/addons/capabilities", () => ({ buildPhisAddonCapabilities: () => ({}) }));
vi.mock("@/lib/addons/core-capabilities", () => ({ isPhisAddonCapabilityDeliverable: () => true }));
vi.mock("@/lib/addons/hook-verification", () => ({
  // Short, so a lease renewal happens within a test: every 10 ms.
  PHIS_ADDON_HOOK_ATTEMPT_LEASE_GRACE_MS: 20,
  verifyPhisAddonHookDelivery: async (input: { siteId: number; body: Uint8Array }) => {
    if (state.verificationMode === "rejected") return { outcome: "rejected", reason: "bad signature" };
    if (state.verificationMode === "unavailable") return { outcome: "unavailable", reason: "missing secret" };
    if (state.verificationMode === "duplicate") return { outcome: "duplicate" };
    if (state.retry) {
      // The attempt store's answers, as `claimPhisAddonHookDeliveryAttempt` gives them (pg-tested there).
      const body = new TextDecoder().decode(input.body);
      const current = state.attempt;
      if (current && (current.site !== input.siteId || current.body !== body)) return { outcome: "mismatch" };
      if (current?.state === "completed") return { outcome: "duplicate" };
      if (current?.state === "running") return { outcome: "running", retryAfterSeconds: 61 };
      state.attemptTokens += 1;
      const token = `token-${state.attemptTokens}`;
      state.attempt = { state: "running", token, site: input.siteId, body };
      return { outcome: "verified", claim: { kind: "attempt", deliveryId: "delivery-1", token } };
    }
    if (!state.claimOnVerify) return { outcome: "verified" };
    if (state.claim) return { outcome: "duplicate" };
    state.claim = { deliveryId: "delivery-1", receivedAt: "2026-12-12 20:00:00.123456+00" };
    return { outcome: "verified", claim: { kind: "once", ...state.claim } };
  },
}));
vi.mock("@/db/addon-hook-deliveries", () => ({
  releasePhisAddonHookDelivery: async (owner: string, deliveryId: string, receivedAt: string) => {
    state.releases.push([owner, deliveryId, receivedAt]);
    if (state.releaseFails) throw new Error("claim cleanup failed");
    if (state.claim?.deliveryId === deliveryId && state.claim.receivedAt === receivedAt) state.claim = null;
  },
  settlePhisAddonHookDeliveryAttempt: async (input: { token: string; settlement: "complete" | "release" }) => {
    const held = state.attempt?.state === "running" && state.attempt.token === input.token;
    state.settles.push({ token: input.token, settlement: input.settlement, held });
    if (held && state.attempt) {
      state.attempt = { ...state.attempt, state: input.settlement === "complete" ? "completed" : "failed", token: null };
    }
    return held;
  },
  renewPhisAddonHookDeliveryAttempt: async (input: { token: string; leaseMs: number }) => {
    const held = state.attempt?.state === "running" && state.attempt.token === input.token;
    state.renewals.push({ token: input.token, leaseMs: input.leaseMs, held });
    return held;
  },
}));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null, guardPhiTransportRequest: async () => null, guardPhiTransportKey: async () => null, guardPhiTransportHook: async () => null }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null, getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/site-context", () => ({
  resolveSiteFromHeaders: async () => ({
    id: state.requestSite, key: "demo", publicBaseUrl: "https://demo.example", timeZone: "UTC", defaultLocale: "en",
  }),
}));
vi.mock("@/lib/config", () => ({ getPhisConfigSync: () => ({}) }));
vi.mock("@/lib/config-core", () => ({ resolvePhiSiteSourceLocale: () => "en" }));
vi.mock("@/lib/locale", () => ({ resolveRequestLocale: () => "en", resolveSiteLocale: () => ({ locale: "en" }) }));
vi.mock("@/db/sites", () => ({ readSiteAvailableLocales: async () => ["en", "de"] }));
vi.mock("@/lib/addons/client-context", () => ({
  readPhisAddonClient: () => null,
  withoutPhisClientHeaders: (headers: Headers) => headers,
}));
vi.mock("@/lib/log", () => ({
  createLogger: () => ({ info: () => undefined, warn: () => undefined, error: () => undefined }),
}));
vi.mock("@/db/user-sessions", () => ({ getSessionFromRequest: async () => null, touchSession: async () => undefined }));
vi.mock("@/lib/operator-auth", () => ({ getOperatorSessionFromRequest: async () => null }));
vi.mock("@/lib/addons/levels-capability", () => ({
  decidePhisAreaAdmission: () => ({ admitted: true }),
  phisOwnLadderOf: () => undefined,
  readPhisActingSubject: async () => null,
}));

import { dispatchPhisAddonRequest, phisAddonHookAttemptSettlement } from "./dispatcher";

function send() {
  return dispatchPhisAddonRequest(
    new NextRequest("http://localhost/api/v1/hooks/acme/github/push", {
      method: "POST",
      headers: { "x-phis-site-key": "demo", "x-delivery-id": "delivery-1", "x-signature": "verified" },
      body: state.requestBody,
    }),
    "hook",
    { scope: "acme", name: "github", path: ["push"] },
  );
}

function ok() {
  return Response.json({ accepted: true });
}

beforeEach(() => {
  state.verificationMode = "verified";
  state.claimOnVerify = true;
  state.retry = false;
  state.claim = null;
  state.releases = [];
  state.attempt = null;
  state.attemptTokens = 0;
  state.settles = [];
  state.renewals = [];
  state.requestSite = 3;
  state.requestBody = "{}";
  state.releaseFails = false;
  state.loadFails = false;
  state.mismatch = false;
  state.missingHandler = false;
  state.starts = 0;
  state.handler = () => ok();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a verified hook without deliveryRetry", () => {
  it("keeps a successful claim and answers the repeated delivery as a duplicate", async () => {
    expect((await send()).status).toBe(200);
    expect(state.claim).toEqual({ deliveryId: "delivery-1", receivedAt: "2026-12-12 20:00:00.123456+00" });
    expect(state.releases).toEqual([]);

    const duplicate = await send();
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ duplicate: true });
    expect(state.starts).toBe(1);
    expect(state.releases).toEqual([]);
  });

  it("releases a handler throw so the same signed delivery can run again", async () => {
    let attempts = 0;
    state.handler = () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary handler failure");
      return ok();
    };

    expect((await send()).status).toBe(503);
    expect(state.claim).toBeNull();
    expect(state.releases).toHaveLength(1);
    expect((await send()).status).toBe(200);
    expect(attempts).toBe(2);
  });

  it.each([400, 500])("releases a handler response with status %i", async (status) => {
    state.handler = () => Response.json({ retry: true }, { status });

    expect((await send()).status).toBe(status);
    expect(state.claim).toBeNull();
    expect(state.releases).toHaveLength(1);
  });

  it.each([
    ["runtime load failure", () => { state.loadFails = true; }],
    ["runtime manifest mismatch", () => { state.mismatch = true; }],
    ["missing handler", () => { state.missingHandler = true; }],
    ["invalid handler response", () => { state.handler = () => "not a Response"; }],
  ])("releases a verified claim on %s", async (_label, arrange) => {
    arrange();

    expect((await send()).status).toBe(503);
    expect(state.claim).toBeNull();
    expect(state.releases).toHaveLength(1);
  });

  it("does not release an invalid signature or a verified hook without a delivery claim", async () => {
    state.claim = { deliveryId: "delivery-1", receivedAt: "2026-12-12 20:00:00.123456+00" };
    state.verificationMode = "rejected";
    expect((await send()).status).toBe(401);
    expect(state.claim).not.toBeNull();
    expect(state.releases).toEqual([]);

    state.verificationMode = "verified";
    state.claim = null;
    state.claimOnVerify = false;
    expect((await send()).status).toBe(200);
    expect(state.releases).toEqual([]);
  });

  it("keeps a claim when cleanup fails and suppresses a duplicate", async () => {
    state.releaseFails = true;
    state.handler = () => { throw new Error("handler failed"); };

    expect((await send()).status).toBe(503);
    expect(state.claim).not.toBeNull();
    expect((await send()).status).toBe(200);
    expect(state.starts).toBe(1);
  });

  it("keeps the in-flight claim after timeout, then releases it after a late failure", async () => {
    let rejectHandler!: (error: Error) => void;
    state.handler = () => new Promise((_resolve, reject) => { rejectHandler = reject; });

    expect((await send()).status).toBe(504);
    expect(state.claim).not.toBeNull();
    expect(await (await send()).json()).toMatchObject({ duplicate: true });
    expect(state.starts).toBe(1);
    expect(state.releases).toEqual([]);

    rejectHandler(new Error("late handler failure"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.claim).toBeNull();
    state.handler = () => ok();
    expect((await send()).status).toBe(200);
    expect(state.starts).toBe(2);
  });

  it("keeps a claim when the timed-out handler eventually succeeds", async () => {
    let resolveHandler!: (response: Response) => void;
    state.handler = () => new Promise((resolve) => { resolveHandler = resolve; });

    expect((await send()).status).toBe(504);
    resolveHandler(ok());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(state.claim).not.toBeNull();
    expect(state.releases).toEqual([]);
    expect(await (await send()).json()).toMatchObject({ duplicate: true });
  });
});

describe("a verified hook with deliveryRetry onFailure", () => {
  beforeEach(() => { state.retry = true; });

  it("refuses an invalid signature before any claim", async () => {
    state.verificationMode = "rejected";
    expect((await send()).status).toBe(401);
    expect(state.attempt).toBeNull();
    expect(state.starts).toBe(0);
  });

  it("completes on 2xx and acknowledges the next delivery of the id as a duplicate", async () => {
    expect((await send()).status).toBe(200);
    expect(state.attempt?.state).toBe("completed");
    expect(state.settles).toEqual([{ token: "token-1", settlement: "complete", held: true }]);

    const duplicate = await send();
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ ok: true, duplicate: true });
    expect(state.starts).toBe(1);
  });

  it("completes on a permanent refusal: a redelivery is a duplicate", async () => {
    state.handler = () => Response.json({ error: "unknown repository" }, { status: 422 });

    expect((await send()).status).toBe(422);
    expect(state.attempt?.state).toBe("completed");
    expect(await (await send()).json()).toMatchObject({ duplicate: true });
    expect(state.starts).toBe(1);
  });

  it.each([408, 429, 500, 503])("releases on a retryable %i and handles the redelivery", async (status) => {
    let calls = 0;
    state.handler = () => { calls += 1; return calls === 1 ? Response.json({}, { status }) : ok(); };

    expect((await send()).status).toBe(status);
    expect(state.attempt?.state).toBe("failed");
    expect((await send()).status).toBe(200);
    expect(state.attempt?.state).toBe("completed");
    expect(calls).toBe(2);
    expect(state.settles.map((settle) => settle.token)).toEqual(["token-1", "token-2"]);
  });

  it("releases a handler that threw or answered no Response", async () => {
    state.handler = () => { throw new Error("temporary failure"); };
    expect((await send()).status).toBe(503);
    expect(state.attempt?.state).toBe("failed");

    state.handler = () => "not a Response";
    expect((await send()).status).toBe(503);
    expect(state.attempt?.state).toBe("failed");
    expect(state.starts).toBe(2);
  });

  it("releases a claim whose handler never ran", async () => {
    state.loadFails = true;
    expect((await send()).status).toBe(503);
    expect(state.attempt?.state).toBe("failed");
    expect(state.starts).toBe(0);
  });

  it("answers a delivery while an attempt runs with a retryable 409", async () => {
    let resolveHandler!: (response: Response) => void;
    state.handler = () => new Promise((resolve) => { resolveHandler = resolve; });
    const first = send();
    await tick();
    await tick();

    const second = await send();
    expect(second.status).toBe(409);
    expect(second.headers.get("retry-after")).toBe("61");
    expect(state.starts).toBe(1);

    resolveHandler(ok());
    expect((await first).status).toBe(200);
    expect(state.attempt?.state).toBe("completed");
  });

  it("keeps a timed-out attempt running: a redelivery hears 409, the late success completes it", async () => {
    let resolveLate!: (response: Response) => void;
    state.handler = () => new Promise((resolve) => { resolveLate = resolve; });

    expect((await send()).status).toBe(504);
    expect(state.attempt).toMatchObject({ state: "running", token: "token-1" });
    expect(state.settles).toEqual([]);

    const redelivery = await send();
    expect(redelivery.status).toBe(409);
    expect(redelivery.headers.get("retry-after")).toBe("61");
    expect(state.starts).toBe(1);

    resolveLate(ok());
    await tick();
    expect(state.settles).toEqual([{ token: "token-1", settlement: "complete", held: true }]);
    expect(state.attempt?.state).toBe("completed");
    expect(await (await send()).json()).toMatchObject({ duplicate: true });
    expect(state.starts).toBe(1);
  });

  it("releases a timed-out attempt when its handler fails late; the redelivery is handled", async () => {
    let rejectLate!: (error: Error) => void;
    state.handler = () => new Promise((_resolve, reject) => { rejectLate = reject; });

    expect((await send()).status).toBe(504);
    expect(state.attempt?.state).toBe("running");

    rejectLate(new Error("late handler failure"));
    await tick();
    expect(state.settles).toEqual([{ token: "token-1", settlement: "release", held: true }]);
    expect(state.attempt?.state).toBe("failed");

    state.handler = () => ok();
    expect((await send()).status).toBe(200);
    expect(state.attempt).toMatchObject({ state: "completed" });
    expect(state.settles.map((settle) => settle.token)).toEqual(["token-1", "token-2"]);
  });

  it("renews the lease while a timed-out handler runs on, and stops once it settles", async () => {
    let resolveLate!: (response: Response) => void;
    state.handler = () => new Promise((resolve) => { resolveLate = resolve; });

    expect((await send()).status).toBe(504);
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(state.renewals.length).toBeGreaterThanOrEqual(2);
    expect(state.renewals.every((renewal) => renewal.token === "token-1" && renewal.leaseMs === 20 && renewal.held)).toBe(true);

    resolveLate(ok());
    await tick();
    const renewed = state.renewals.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.renewals).toHaveLength(renewed);
    expect(state.attempt?.state).toBe("completed");
  });

  it("renews no lease for an attempt that answered in time", async () => {
    expect((await send()).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.renewals).toEqual([]);
  });

  it("stops renewing once the token no longer holds; the late worker settles nothing", async () => {
    let resolveLate!: (response: Response) => void;
    state.handler = () => new Promise((resolve) => { resolveLate = resolve; });

    expect((await send()).status).toBe(504);
    // The process stalled past its lease, and a redelivery took the claim over with a new token.
    state.attempt = { state: "running", token: "token-2", site: 3, body: "{}" };
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.renewals.filter((renewal) => !renewal.held)).toHaveLength(1);
    const renewed = state.renewals.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(state.renewals).toHaveLength(renewed);

    resolveLate(ok());
    await tick();
    expect(state.settles).toEqual([{ token: "token-1", settlement: "complete", held: false }]);
    expect(state.attempt).toMatchObject({ state: "running", token: "token-2" });
  });

  it("refuses a redelivery of the id for another Site or body with 422", async () => {
    state.handler = () => Response.json({}, { status: 500 });
    expect((await send()).status).toBe(500);

    state.requestBody = '{"other":true}';
    expect((await send()).status).toBe(422);
    state.requestBody = "{}";
    state.requestSite = 4;
    expect((await send()).status).toBe(422);
    expect(state.starts).toBe(1);
  });

  it("states the settlement for each kind of answer", () => {
    expect(phisAddonHookAttemptSettlement(new Response(null, { status: 204 }))).toBe("complete");
    expect(phisAddonHookAttemptSettlement(new Response(null, { status: 404 }))).toBe("complete");
    expect(phisAddonHookAttemptSettlement(new Response(null, { status: 408 }))).toBe("release");
    expect(phisAddonHookAttemptSettlement(new Response(null, { status: 429 }))).toBe("release");
    expect(phisAddonHookAttemptSettlement(new Response(null, { status: 502 }))).toBe("release");
    expect(phisAddonHookAttemptSettlement(new Response(null, { status: 302 }))).toBe("release");
    expect(phisAddonHookAttemptSettlement(undefined)).toBe("release");
  });
});
