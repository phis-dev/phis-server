import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { buildSessionCookieValue, SESSION_COOKIE_NAME, sha256Bytes } from "@/lib/auth";

const mocks = vi.hoisted(() => ({
  config: { current: {} as Record<string, unknown> },
  /** SHA-256 hex of a key -> the Site it is one of. */
  keys: new Map<string, string>(),
  sessions: new Map<string, { siteKey: string; hash: Buffer }>(),
  events: [] as string[],
  limited: [] as string[],
  counts: new Map<string, number>(),
}));

vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getPhisConfigSync: () => mocks.config.current,
}));
vi.mock("@/lib/db", () => ({
  getPool: () => ({
    query: async (_sql: string, values: unknown[]) => {
      const session = mocks.sessions.get(String(values[0]));
      return { rows: session && session.siteKey === values[1] ? [{ session_secret_hash: session.hash }] : [] };
    },
  }),
}));
vi.mock("@/db/site-credentials.mts", () => ({
  findPhisSiteCredentialWithDb: async (_db: unknown, input: { siteKey: string | null; secretHash: Buffer }) => {
    const siteKey = mocks.keys.get(input.secretHash.toString("hex"));
    return siteKey && (input.siteKey === null || siteKey === input.siteKey) ? { id: `id-${siteKey}`, siteId: 1 } : null;
  },
  notePhisSiteCredentialUseWithDb: async () => {},
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: (_level: string, event: string) => { mocks.events.push(event); } }));
vi.mock("@/lib/rate-limit", () => ({
  getClientIp: () => "198.51.100.9",
  checkRateLimit: async (key: string, limit = 60) => {
    const count = (mocks.counts.get(key) ?? 0) + 1;
    mocks.counts.set(key, count);
    mocks.limited.push(key);
    return count > limit ? 30 : null;
  },
}));

const { getPhiTransportDoorMark } = await import("@/lib/transport-door");
const { guardApiV1, guardPhiTransportKey, guardPhiTransportHook, guardPhiTransportRequest, isPhiSiteOwnServerCall, resetApiV1SiteKeyCacheForTest } = await import("@/lib/api-v1-guard");

const OWN = "a".repeat(64);
const OTHER = "b".repeat(64);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const MEMBER_TOKEN = `phismt_${"1".repeat(32)}_${"2".repeat(64)}`;
const DOOR = { "x-phis-transport-door": getPhiTransportDoorMark() };
const PUBLIC = { "x-phis-public-proxy": "1" };
const transportFrom = (address: string) => ({ ...DOOR, "x-phis-transport-address": address });
const TRANSPORT = transportFrom("203.0.113.10");

beforeEach(() => {
  mocks.config.current = { api: { internalToken: "operator-token", publicToken: "public-token" } };
  mocks.keys.clear();
  mocks.keys.set(sha256(OWN), "alpha");
  mocks.keys.set(sha256(OTHER), "beta");
  mocks.sessions.clear();
  mocks.events = [];
  mocks.limited = [];
  mocks.counts.clear();
  resetApiV1SiteKeyCacheForTest();
});

function request(path: string, headers: Record<string, string> = {}, method = "GET") {
  return new Request(`https://core.test${path}`, {
    method,
    headers: { "user-agent": "phis-ui/test", "x-phis-site-key": "alpha", ...headers },
  });
}

/*
 * What the transport listener marked is answered for a confirmed Site key alone, whatever class the route has.
 */
describe("over the transport host", () => {
  const options = [{ token: "site" }, { token: "operator" }, {}, { allowMissingToken: true }] as const;

  it("refuses the operator's token, the public token, no key, a wrong key and another Site's key", async () => {
    for (const option of options) {
      for (const token of ["operator-token", "public-token", null, "c".repeat(64), OTHER]) {
        const headers = { ...TRANSPORT, ...(token ? { "x-phis-token": token } : {}) };
        const refused = await guardApiV1(request("/api/v1/site/page", headers), option);
        expect(refused?.status, `${JSON.stringify(option)} ${token}`).toBe(403);
      }
    }
  });

  it("opens a Site route to the Site's own key, and an operator route not even then", async () => {
    const headers = { ...TRANSPORT, "x-phis-token": OWN };
    expect(await guardApiV1(request("/api/v1/site/page", headers), { token: "site" })).toBeNull();
    expect((await guardApiV1(request("/api/v1/operator/sites/alpha/theme", headers), { token: "operator" }))?.status).toBe(403);
  });

  it("is not opened by the relay header where the route is no hook", async () => {
    const refused = await guardApiV1(request("/api/v1/site/page", { ...TRANSPORT, "x-phis-relay-token": OWN }), { token: "site" });
    expect(refused?.status).toBe(403);
  });

  it("answers a relayed hook for the key of the named Site only", async () => {
    const hook = (headers: Record<string, string>) =>
      guardPhiTransportHook(request("/api/v1/hooks/acme/pay/notify", { ...TRANSPORT, ...headers }, "POST"));
    expect((await hook({}))?.status).toBe(403);
    expect((await hook({ "x-phis-relay-token": "c".repeat(64) }))?.status).toBe(403);
    expect((await hook({ "x-phis-relay-token": OTHER }))?.status).toBe(403);
    expect((await hook({ "x-phis-relay-token": "operator-token" }))?.status).toBe(403);
    expect(await hook({ "x-phis-relay-token": OWN })).toBeNull();
    expect(await hook({ "x-phis-token": OWN })).toBeNull();
  });

  it("leaves a hook that did not come that way as it was", async () => {
    expect(await guardPhiTransportHook(request("/api/v1/hooks/acme/pay/notify", {}, "POST"))).toBeNull();
  });

  it("takes the relay header on hooks alone, and a member token on none of the unguarded routes", async () => {
    const relayed = request("/api/v1/ready", { ...TRANSPORT, "x-phis-relay-token": OWN });
    expect((await guardPhiTransportRequest(relayed))?.status).toBe(403);
    expect(await guardPhiTransportRequest(request("/api/v1/ready", { ...TRANSPORT, "x-phis-token": OWN }))).toBeNull();
    const withToken = request("/api/v1/hooks/acme/pay/notify", { "x-phis-member-token": MEMBER_TOKEN }, "POST");
    expect((await guardPhiTransportHook(withToken))?.status).toBe(403);
  });

  it("takes the transport header for nothing on any other port", async () => {
    // Neither narrowed nor widened: the operator's token works as without it, no key stays no key.
    const header = { "x-phis-transport-address": "203.0.113.10" };
    expect(await guardApiV1(request("/api/v1/site/page", { "x-phis-token": "operator-token", ...header }), {})).toBeNull();
    expect((await guardApiV1(request("/api/v1/site/page", header), { token: "site" }))?.status).toBe(403);
    expect((await guardApiV1(request("/api/v1/site/page", { ...header, "x-phis-token": "c".repeat(64) }), { token: "site" }))?.status).toBe(403);
    expect(mocks.events).toEqual([]);
    mocks.config.current = { api: { transportActsPerMinute: 1 } };
    for (let index = 0; index < 3; index += 1) {
      expect(await guardApiV1(request("/api/v1/auth/password/login", { ...header, "x-phis-token": OWN }, "POST"), { token: "site" })).toBeNull();
    }
    expect(mocks.limited.filter((key) => key.startsWith("transport-act:"))).toEqual([]);
  });

  it("refuses a door mark that is not this process's, whoever asks", async () => {
    const forged = { "x-phis-transport-door": "f".repeat(64), "x-phis-transport-address": "203.0.113.10" };
    for (const token of ["operator-token", OWN]) {
      expect((await guardApiV1(request("/api/v1/site/page", { ...forged, "x-phis-token": token }), {}))?.status).toBe(403);
    }
    expect((await guardPhiTransportKey(request("/api/v1/ready", { ...forged, "x-phis-token": OWN })))?.status).toBe(403);
    expect((await guardPhiTransportHook(request("/api/v1/hooks/a/b/c", forged, "POST")))?.status).toBe(403);
  });

  it("refuses a request on the transport port whose sender the web server did not name", async () => {
    for (const headers of [DOOR, transportFrom(""), transportFrom("unknown"), transportFrom("203.0.113.10, 10.0.0.1")]) {
      expect((await guardApiV1(request("/api/v1/site/page", { ...headers, "x-phis-token": OWN }), { token: "site" }))?.status).toBe(403);
      expect((await guardPhiTransportKey(request("/api/v1/ready", { ...headers, "x-phis-token": OWN })))?.status).toBe(403);
      expect((await guardPhiTransportHook(request("/api/v1/hooks/a/b/c", { ...headers, "x-phis-token": OWN }, "POST")))?.status).toBe(403);
    }
  });

  it("says once when a key comes from a new address", async () => {
    const from = (address: string) => guardApiV1(
      request("/api/v1/site/page", { "x-phis-token": OWN, ...transportFrom(address) }),
      { token: "site" },
    );
    await from("203.0.113.10");
    await from("203.0.113.10");
    await from("203.0.113.11");
    expect(mocks.events).toEqual(["site.credential.new_address", "site.credential.new_address"]);
  });

  it("counts failed keys by the transport address, whatever visitor address the caller names", async () => {
    const attempt = (key: string, address: string, visitor: string) => guardApiV1(
      request("/api/v1/site/page", { "x-phis-token": key, ...transportFrom(address), "x-forwarded-for": visitor }),
      { token: "site" },
    );
    for (let index = 0; index < 20; index += 1) {
      expect((await attempt(index.toString(16).padStart(64, "0"), "203.0.113.20", `198.51.100.${index}`))?.status).toBe(403);
    }
    // Twenty unknown keys: this address gets no lookup for a key it was not confirmed for.
    expect((await attempt(OWN, "203.0.113.20", "198.51.100.200"))?.status).toBe(403);
    expect(await attempt(OWN, "203.0.113.21", "198.51.100.200")).toBeNull();
  });

  it("counts acts without a session per key, a made-up cookie included", async () => {
    mocks.config.current = { api: { transportActsPerMinute: 2 } };
    const login = (cookie?: string, method = "POST") => guardApiV1(
      request("/api/v1/auth/password/login", { ...TRANSPORT, "x-phis-token": OWN, ...(cookie ? { cookie } : {}) }, method),
      { token: "site" },
    );
    const madeUp = `${SESSION_COOKIE_NAME}=${buildSessionCookieValue("00000000-0000-4000-8000-000000000000", "x".repeat(64))}`;
    expect(await login()).toBeNull();
    expect(await login(madeUp)).toBeNull();
    expect((await login(madeUp))?.status).toBe(429);
    // Reads are every visitor's traffic behind one key, and are not counted.
    expect(await login(undefined, "GET")).toBeNull();

    const sessionId = "11111111-1111-4111-8111-111111111111";
    mocks.sessions.set(sessionId, { siteKey: "alpha", hash: sha256Bytes("s".repeat(64)) });
    expect(await login(`${SESSION_COOKIE_NAME}=${buildSessionCookieValue(sessionId, "s".repeat(64))}`)).toBeNull();
  });

  it("counts per key and sender address, so each of a Site's hosts has its own budget", async () => {
    mocks.config.current = { api: { transportActsPerMinute: 1 } };
    const login = (key: string, address: string, site = "alpha") => guardApiV1(
      request("/api/v1/auth/password/login", { ...transportFrom(address), "x-phis-token": key, "x-phis-site-key": site }, "POST"),
      { token: "site" },
    );
    expect(await login(OWN, "203.0.113.30")).toBeNull();
    expect((await login(OWN, "203.0.113.30"))?.status).toBe(429);
    expect(await login(OWN, "203.0.113.31")).toBeNull();
    expect(await login(OTHER, "203.0.113.30", "beta")).toBeNull();
  });

  it("counts an IPv6 sender by its /64", async () => {
    mocks.config.current = { api: { transportActsPerMinute: 1 } };
    const login = (address: string) => guardApiV1(
      request("/api/v1/auth/login", { ...transportFrom(address), "x-phis-token": OWN }, "POST"),
      { token: "site" },
    );
    expect(await login("2001:db8:1:2::1")).toBeNull();
    expect((await login("2001:DB8:1:2:ffff:ffff:ffff:ffff"))?.status).toBe(429);
    expect(await login("2001:db8:1:3::1")).toBeNull();
    // IPv4 written as IPv6 is that one address.
    expect(await login("::ffff:203.0.113.60")).toBeNull();
    expect((await login("203.0.113.60"))?.status).toBe(429);
  });

  it("counts a mail sent and the registrant read, and no other read", async () => {
    mocks.config.current = { api: { transportActsPerMinute: 1 } };
    const call = (path: string, method: string, address: string) => guardApiV1(
      request(path, { ...transportFrom(address), "x-phis-token": OWN }, method),
      { token: "site" },
    );
    const counted = [
      ["/api/v1/email/send", "POST"],
      ["/api/v1/forms/contact", "POST"],
      ["/api/v1/admin/customers/registration-profile", "GET"],
      ["/api/v1/admin/customers/registration-profile", "HEAD"],
    ] as const;
    for (const [index, [path, method]] of counted.entries()) {
      const address = `203.0.113.${40 + index}`;
      expect(await call(path, method, address), `${method} ${path}`).toBeNull();
      expect((await call(path, method, address))?.status, `${method} ${path}`).toBe(429);
    }
    for (const path of ["/api/v1/site/page", "/api/v1/auth/me", "/api/v1/tr"]) {
      expect(await call(path, "GET", "203.0.113.50")).toBeNull();
      expect(await call(path, "GET", "203.0.113.50")).toBeNull();
    }
  });
});

describe("behind Core's public name", () => {
  const options = [{ token: "site" }, {}, { allowMissingToken: true }] as const;

  it("takes no Site key, and says where a Site goes instead", async () => {
    for (const option of options) {
      for (const bearer of [{ "x-phis-token": OWN }, { authorization: `Bearer ${OWN}` }] as Record<string, string>[]) {
        const refused = await guardApiV1(request("/api/v1/site/page", { ...PUBLIC, ...bearer }), option);
        expect(refused?.status).toBe(403);
        expect((await refused?.json() as { error: string }).error).toContain("phis transport");
      }
    }
    const key = { ...PUBLIC, "x-phis-token": OWN };
    expect((await guardPhiTransportKey(request("/api/v1/ready", key)))?.status).toBe(403);
    expect((await guardPhiTransportRequest(request("/api/v1/ready", key)))?.status).toBe(403);
    expect((await guardPhiTransportHook(request("/api/v1/hooks/a/b/c", key, "POST")))?.status).toBe(403);
    const member = await guardApiV1(request("/api/site/cms/theme", { ...key, "x-phis-member-token": MEMBER_TOKEN }), { token: "site" });
    expect(member?.status).toBe(403);
  });

  it("answers a valid key, a wrong one and a revoked one alike, without looking any up", async () => {
    const answers = async (token: string) => {
      const headers = { ...PUBLIC, "x-phis-token": token };
      const all = [
        await guardApiV1(request("/api/v1/site/page", headers), { token: "site" }),
        await guardApiV1(request("/api/v1/tr", { ...PUBLIC, authorization: `Bearer ${token}` }), {}),
        await guardPhiTransportKey(request("/api/v1/ready", headers)),
        await guardPhiTransportRequest(request("/api/v1/ready", headers)),
        await guardPhiTransportHook(request("/api/v1/hooks/a/b/c", headers, "POST")),
        await guardPhiTransportHook(request("/api/v1/hooks/a/b/c", { ...PUBLIC, "x-phis-relay-token": token }, "POST")),
      ];
      return Promise.all(all.map(async (response) => [response?.status, await response?.json()]));
    };
    const valid = await answers(OWN);
    expect(valid.map(([status]) => status)).toEqual(Array(6).fill(403));
    expect(await answers("f".repeat(64))).toEqual(valid);
    mocks.keys.clear();
    resetApiV1SiteKeyCacheForTest();
    expect(await answers(OWN)).toEqual(valid);
    expect(mocks.limited).toEqual([]);
  });

  it("keeps serving the operator, the public token, no token and hooks", async () => {
    expect(await guardApiV1(request("/api/v1/operator/sites/alpha/theme", { ...PUBLIC, "x-phis-token": "operator-token" }), { token: "operator" })).toBeNull();
    expect(await guardApiV1(request("/api/v1/tr", { ...PUBLIC, "x-phis-token": "public-token" }), {})).toBeNull();
    expect(await guardApiV1(request("/api/v1/locales", PUBLIC), { allowMissingToken: true })).toBeNull();
    expect(await guardPhiTransportRequest(request("/api/v1/ready", PUBLIC))).toBeNull();
    const hook = request("/api/v1/hooks/a/b/c", { ...PUBLIC, authorization: "Bearer a-providers-own-secret" }, "POST");
    expect(await guardPhiTransportHook(hook)).toBeNull();
  });
});

describe("a Site server's own call", () => {
  const own = (headers: Record<string, string>) => isPhiSiteOwnServerCall(request("/api/v1/hooks/a/b/c", headers));

  it("is the Site's confirmed key and nothing that speaks of a visitor", async () => {
    expect(await own({ "x-phis-token": OWN })).toBe(true);
    expect(await own({ authorization: `Bearer ${OWN}` })).toBe(true);
    expect(await own({ ...TRANSPORT, "x-phis-token": OWN })).toBe(true);
    for (const headers of [
      {}, { "x-phis-token": "f".repeat(64) }, { "x-phis-token": OTHER }, { "x-phis-token": "public-token" },
      { "x-phis-token": "operator-token" }, { "x-phis-token": OWN, "x-forwarded-for": "198.51.100.1" },
      // A visitor relayed by a Site that vouches for no address.
      { "x-phis-token": OWN, "x-forwarded-host": "shop.example" }, { "x-phis-token": OWN, "x-real-ip": "198.51.100.1" },
      { "x-phis-relay-token": OWN },
    ] as Record<string, string>[]) {
      expect(await own(headers), JSON.stringify(headers)).toBe(false);
    }
    expect(await isPhiSiteOwnServerCall(request("/x", { "x-phis-token": OWN, "x-phis-site-key": "" }))).toBe(false);
  });
});

describe("a member token at the guard", () => {
  it("is refused without the Site's key, or beside another Site's", async () => {
    const headers = { "x-phis-member-token": MEMBER_TOKEN };
    for (const key of [null, "operator-token", "public-token", OTHER]) {
      const refused = await guardApiV1(
        request("/api/site/cms/theme", { ...headers, ...(key ? { "x-phis-token": key } : {}) }),
        {},
      );
      expect(refused?.status).toBe(403);
    }
  });

  it("opens only the routes of its table", async () => {
    const headers = { "x-phis-member-token": MEMBER_TOKEN, "x-phis-token": OWN };
    expect(await guardApiV1(request("/api/site/cms/theme", headers), { token: "site" })).toBeNull();
    for (const path of ["/api/v1/auth/me", "/api/v1/auth/account/tokens", "/api/site/admin/member-tokens", "/api/v1/site/page"]) {
      const refused = await guardApiV1(request(path, headers), { token: "site" });
      expect(refused?.status).toBe(403);
      expect(await refused?.json()).toMatchObject({ code: "member_token_route" });
    }
  });
});
