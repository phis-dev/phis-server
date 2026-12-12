import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

const fixture = vi.hoisted(() => {
  const state = {
    verificationMode: "verified" as "verified" | "rejected" | "unavailable" | "duplicate",
    claimOnVerify: true,
    claim: null as null | { deliveryId: string; receivedAt: string },
    releases: [] as Array<[string, string, string]>,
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
  verifyPhisAddonHookDelivery: async () => {
    if (state.verificationMode === "rejected") return { outcome: "rejected", reason: "bad signature" };
    if (state.verificationMode === "unavailable") return { outcome: "unavailable", reason: "missing secret" };
    if (state.verificationMode === "duplicate") return { outcome: "duplicate" };
    if (!state.claimOnVerify) return { outcome: "verified" };
    if (state.claim) return { outcome: "duplicate" };
    state.claim = { deliveryId: "delivery-1", receivedAt: "2026-12-12 20:00:00.123456+00" };
    return { outcome: "verified", claim: state.claim };
  },
}));
vi.mock("@/db/addon-hook-deliveries", () => ({
  releasePhisAddonHookDelivery: async (owner: string, deliveryId: string, receivedAt: string) => {
    state.releases.push([owner, deliveryId, receivedAt]);
    if (state.releaseFails) throw new Error("claim cleanup failed");
    if (state.claim?.deliveryId === deliveryId && state.claim.receivedAt === receivedAt) state.claim = null;
  },
}));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null, getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/site-context", () => ({
  requireSiteFromRequest: async () => ({
    id: 3, key: "demo", publicBaseUrl: "https://demo.example", timeZone: "UTC",
  }),
}));
vi.mock("@/lib/config", () => ({ getPhisConfigSync: () => ({}) }));
vi.mock("@/lib/config-core", () => ({ resolvePhiSiteSourceLocale: () => "en" }));
vi.mock("@/lib/locale", () => ({ resolveRequestLocale: () => "en" }));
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

import { dispatchPhisAddonRequest } from "./dispatcher";

function send() {
  return dispatchPhisAddonRequest(
    new NextRequest("http://localhost/api/v1/hooks/acme/github/push", {
      method: "POST",
      headers: { "x-phis-site-key": "demo", "x-delivery-id": "delivery-1", "x-signature": "verified" },
      body: "{}",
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
  state.claim = null;
  state.releases = [];
  state.releaseFails = false;
  state.loadFails = false;
  state.mismatch = false;
  state.missingHandler = false;
  state.starts = 0;
  state.handler = () => ok();
});

describe("verified hook delivery claim settlement", () => {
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
