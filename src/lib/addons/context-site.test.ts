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
  seen: [] as Array<{ kind: string; site: unknown; clientIp?: unknown; client?: unknown; headers?: Headers }>,
}));
const entry = vi.hoisted(() => {
  const manifest = {
    addonId: "@acme/days",
    requiredCoreCapabilities: [],
    requestContext: ["userAgent", "platform", "languages"],
    apiRoutes: [{ id: "day", method: "GET", path: "day", handler: "day", auth: "internal", siteScoped: true }],
    hooks: [{ id: "ping", method: "POST", path: "ping", handler: "ping", bodyLimitBytes: 1024, rateLimitClass: "hook", timeoutMs: 5_000, siteScoped: true }],
    jobs: [],
    commands: [{ id: "day.show", handler: "showDay", description: "Shows the Site's day.", area: "app" }],
  };
  const respond = (kind: string) => (context: { site: unknown; clientIp: unknown; client: unknown; headers: Headers }) => {
    state.seen.push({ kind, site: context.site, clientIp: context.clientIp, client: context.client, headers: context.headers });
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

import { PhisClientFlag } from "@phis/contracts/addon";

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

describe("the client on a request and a hook", () => {
  beforeEach(() => {
    state.seen.length = 0;
    state.site = { id: 3, key: "days", name: "Days", sourceLocale: "en", defaultLocale: "en", flags: 1, publicBaseUrl: "https://days.example", timeZone: "UTC" };
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const visitor = {
    "x-phis-site-key": "days",
    "x-forwarded-for": "6.6.6.6, 203.0.113.9",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0",
    "accept-language": "de-ch, en;q=0.5",
    "sec-gpc": "1",
    cookie: "session=secret",
    referer: "https://days.example/page",
    "stripe-signature": "t=1,v1=abc",
  };

  it("hands routes the address and routes and hooks the client, the address counted from the right through the trusted hops, never the first entry", async () => {
    vi.stubEnv("TRUST_PROXY", "1");
    await dispatchPhisAddonRequest(new NextRequest("http://localhost/api/addons/acme/days/day", { method: "GET", headers: visitor }), "api",
      { scope: "acme", name: "days", path: ["day"] });
    const expected = {
      userAgent: visitor["user-agent"],
      platform: "windows",
      languages: ["de-CH", "en"],
      flags: PhisClientFlag.GlobalPrivacyControl,
    };
    expect(state.seen.at(-1)).toMatchObject({ kind: "request", clientIp: "203.0.113.9", client: expected });
    await dispatchPhisAddonRequest(new NextRequest("http://localhost/api/hooks/acme/days/ping", { method: "POST", headers: visitor, body: "{}" }), "hook",
      { scope: "acme", name: "days", path: ["ping"] });
    // A hook has no visitor to name an address for, yet the Site's door puts a browser behind it.
    expect(state.seen.at(-1)).toMatchObject({ kind: "hook", clientIp: null, client: expected });
  });

  it("withholds the headers that speak of the client and keeps the others", async () => {
    vi.stubEnv("TRUST_PROXY", "1");
    await dispatchPhisAddonRequest(new NextRequest("http://localhost/api/hooks/acme/days/ping", { method: "POST", headers: visitor, body: "{}" }), "hook",
      { scope: "acme", name: "days", path: ["ping"] });
    const headers = state.seen.at(-1)!.headers!;
    for (const name of ["user-agent", "accept-language", "sec-gpc", "cookie", "referer", "x-forwarded-for"]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(headers.get("stripe-signature")).toBe("t=1,v1=abc");
  });

  it("has no client where no proxy is trusted or the request names no address", async () => {
    vi.stubEnv("TRUST_PROXY", "0");
    await dispatchPhisAddonRequest(new NextRequest("http://localhost/api/addons/acme/days/day", { method: "GET", headers: visitor }), "api",
      { scope: "acme", name: "days", path: ["day"] });
    expect(state.seen.at(-1)).toMatchObject({ kind: "request", clientIp: null, client: null });
    // A Site rendering a page calls Core with its own User-Agent and no forwarding header.
    vi.stubEnv("TRUST_PROXY", "1");
    await dispatchPhisAddonRequest(new NextRequest("http://localhost/api/addons/acme/days/day", { method: "GET",
      headers: { "x-phis-site-key": "days", "user-agent": "Next.js Site" } }), "api", { scope: "acme", name: "days", path: ["day"] });
    expect(state.seen.at(-1)).toMatchObject({ kind: "request", clientIp: null, client: null });
  });
});
