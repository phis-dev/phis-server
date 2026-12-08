import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

/**
 * A request, a hook and a command hand the handler the Site's zone as the Site's record holds it.
 *
 * The record is stood in for here; that the readers fill it from `phis.sites.time_zone`, with `UTC` for
 * a Site that never named one, is `site-time-zone.pg.test.ts`'s to show.
 */

const state = vi.hoisted(() => ({
  site: null as null | Record<string, unknown>,
  seen: [] as Array<{ kind: string; site: unknown; clientIp?: unknown }>,
}));
const entry = vi.hoisted(() => {
  const manifest = {
    addonId: "@acme/days",
    requiredCoreCapabilities: [],
    apiRoutes: [{ id: "day", method: "GET", path: "day", handler: "day", auth: "internal", siteScoped: true }],
    hooks: [{ id: "ping", method: "POST", path: "ping", handler: "ping", bodyLimitBytes: 1024, rateLimitClass: "hook", timeoutMs: 5_000, siteScoped: true }],
    jobs: [],
    commands: [{ id: "day.show", handler: "showDay", description: "Shows the Site's day.", area: "app" }],
  };
  const respond = (kind: string) => (context: { site: unknown; clientIp: unknown }) => {
    state.seen.push({ kind, site: context.site, clientIp: context.clientIp });
    return Response.json({ ok: true });
  };
  const phisAddon = {
    manifest,
    apiHandlers: { day: respond("request") },
    hookHandlers: { ping: respond("hook") },
    commandHandlers: { showDay: (context: { site: unknown }) => { state.seen.push({ kind: "command", site: context.site }); return null; } },
  };
  return { flags: 1, manifest, manifestDigest: "digest", load: async () => ({ phisAddon }) };
});

vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({ "@acme/days": entry }),
  readPhisAddonServability: () => "ok",
  isPhisAddonRuntimeManifestCurrent: () => true,
}));
vi.mock("@/lib/addons/registry-state", () => ({ verifyPhisAddonRegistryState: async () => "ready" }));
vi.mock("@/lib/addons/capabilities", () => ({ buildPhisAddonCapabilities: () => ({}) }));
vi.mock("@/lib/addons/core-capabilities", () => ({ isPhisAddonCapabilityDeliverable: () => true }));
// The command's Area is the App: the person named is a member, which is all it asks.
vi.mock("@/lib/addons/levels-capability", () => ({
  readPhisActingSubject: async () => ({ authenticated: true, enabled: true, coreRoleFlags: 0, roleClaims: [], levelClaims: [] }),
  decidePhisAreaAdmission: () => ({ admitted: true }),
  phisOwnLadderOf: () => undefined,
}));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null, getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/site-context", () => ({ requireSiteFromRequest: async () => state.site }));

import { dispatchPhisAddonRequest } from "./dispatcher";
import { runPhisAddonCommand } from "./commands";

const cases = [
  { label: "Europe/Zurich", timeZone: "Europe/Zurich" },
  { label: "UTC", timeZone: "UTC" },
];

function lastSeen(kind: string) {
  return state.seen.filter((entry) => entry.kind === kind).at(-1)?.site;
}

describe("the Site's zone on a request, a hook and a command", () => {
  beforeEach(() => {
    state.seen.length = 0;
  });

  it.each(cases)("reaches a request and a hook handler ($label)", async ({ timeZone }) => {
    state.site = {
      id: 3, key: "days", name: "Days", sourceLocale: "en", defaultLocale: "en", flags: 1,
      publicBaseUrl: "https://days.example", timeZone,
    };
    const headers = { "x-phis-site-key": "days" };
    const request = await dispatchPhisAddonRequest(
      new NextRequest("http://localhost/api/addons/acme/days/day", { method: "GET", headers }),
      "api",
      { scope: "acme", name: "days", path: ["day"] },
    );
    expect(request.status).toBe(200);
    // Exactly these five: the rest of the Site's record is Core's, not the handler's.
    expect(lastSeen("request")).toEqual({ id: 3, key: "days", publicBaseUrl: "https://days.example", timeZone, sourceLocale: "en" });

    const hook = await dispatchPhisAddonRequest(
      new NextRequest("http://localhost/api/hooks/acme/days/ping", { method: "POST", headers, body: "{}" }),
      "hook",
      { scope: "acme", name: "days", path: ["ping"] },
    );
    expect(hook.status).toBe(200);
    expect(lastSeen("hook")).toEqual({ id: 3, key: "days", publicBaseUrl: "https://days.example", timeZone, sourceLocale: "en" });
  });

  it.each(cases)("reaches a command handler ($label)", async ({ timeZone }) => {
    const site = { id: 3, key: "days", publicBaseUrl: "https://days.example", timeZone };
    const outcome = await runPhisAddonCommand({ addonId: "@acme/days", commandId: "day.show", site, actorUserId: 9, input: null });
    expect(outcome.ok).toBe(true);
    // The Site's source language is Core's configuration's, read by the runner.
    expect(lastSeen("command")).toEqual({ ...site, sourceLocale: "en" });
  });
});

describe("the visitor's address on a request, and none on a hook", () => {
  beforeEach(() => {
    state.seen.length = 0;
    state.site = { id: 3, key: "days", name: "Days", sourceLocale: "en", defaultLocale: "en", flags: 1, publicBaseUrl: "https://days.example", timeZone: "UTC" };
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("reads the forwarding header from the right through the trusted hops, never its first entry", async () => {
    vi.stubEnv("TRUST_PROXY", "1");
    const headers = { "x-phis-site-key": "days", "x-forwarded-for": "6.6.6.6, 203.0.113.9" };
    await dispatchPhisAddonRequest(new NextRequest("http://localhost/api/addons/acme/days/day", { method: "GET", headers }), "api",
      { scope: "acme", name: "days", path: ["day"] });
    expect(state.seen.at(-1)).toMatchObject({ kind: "request", clientIp: "203.0.113.9" });
    // A provider's server delivers a hook: there is no visitor to name.
    await dispatchPhisAddonRequest(new NextRequest("http://localhost/api/hooks/acme/days/ping", { method: "POST", headers, body: "{}" }), "hook",
      { scope: "acme", name: "days", path: ["ping"] });
    expect(state.seen.at(-1)).toMatchObject({ kind: "hook", clientIp: null });
  });

  it("names nobody where no proxy is trusted", async () => {
    vi.stubEnv("TRUST_PROXY", "0");
    await dispatchPhisAddonRequest(new NextRequest("http://localhost/api/addons/acme/days/day", { method: "GET",
      headers: { "x-phis-site-key": "days", "x-forwarded-for": "203.0.113.9" } }), "api", { scope: "acme", name: "days", path: ["day"] });
    expect(state.seen.at(-1)).toMatchObject({ kind: "request", clientIp: null });
  });
});
