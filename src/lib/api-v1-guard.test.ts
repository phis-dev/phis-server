import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhisConfig } from "@/lib/config-core";

const mocks = vi.hoisted(() => ({
  getPhisConfigSync: vi.fn(),
  /** The active keys, as `phis.site_credentials` holds them: SHA-256 hex of the key -> its Site and id. */
  keys: new Map<string, { siteKey: string; id: string; siteId: number }>(),
  lookups: 0,
  notes: [] as string[],
}));

vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getPhisConfigSync: mocks.getPhisConfigSync,
}));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/db/site-credentials.mts", () => ({
  // `siteKey: null` finds the key as whichever Site's it is, as the query does by its unique digest.
  findPhisSiteCredentialWithDb: async (_db: unknown, input: { siteKey: string | null; secretHash: Buffer }) => {
    mocks.lookups += 1;
    const key = mocks.keys.get(input.secretHash.toString("hex"));
    return key && (input.siteKey === null || key.siteKey === input.siteKey) ? { id: key.id, siteId: key.siteId } : null;
  },
  notePhisSiteCredentialUseWithDb: async (_db: unknown, id: string) => { mocks.notes.push(id); },
}));

const { guardApiV1, readApiV1TokenMode, resetApiV1SiteKeyCacheForTest } = await import("@/lib/api-v1-guard");

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Makes `secret` an active key of `siteKey`; `revoke` takes it away again, as `phis site credential revoke` does. */
function activeKey(secret: string, siteKey: string, id = `id-${secret}`) {
  mocks.keys.set(sha256(secret), { siteKey, id, siteId: siteKey === "alpha" ? 1 : 2 });
  return { revoke: () => mocks.keys.delete(sha256(secret)) };
}

beforeEach(() => {
  mocks.keys.clear();
  mocks.lookups = 0;
  mocks.notes = [];
  resetApiV1SiteKeyCacheForTest();
});

/*
 * T1: a route of class `site` opens to a key of exactly the Site the request names, `operator` to the
 * operator's token alone.
 */
describe("the token classes", () => {
  const CONFIG = { api: { internalToken: "operator-token", publicToken: "public-token" } };

  const call = (token: string | null, options: Parameters<typeof guardApiV1>[1], siteKey: string | null = "alpha") => {
    const headers: Record<string, string> = { "user-agent": "phis-ui/test" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (siteKey) headers["x-phis-site-key"] = siteKey;
    return guardApiV1(new Request("https://core.test/api/v1/site/page", { headers }), options);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPhisConfigSync.mockReturnValue(CONFIG as PhisConfig);
  });

  it("opens a site route to the Site's own key", async () => {
    activeKey("alpha-key", "alpha");
    expect(await call("alpha-key", { token: "site" })).toBeNull();
  });

  it("refuses the operator's global token on a site route", async () => {
    expect((await call("operator-token", { token: "site" }))?.status).toBe(403);
    expect((await call("operator-token", { token: "site" }, null))?.status).toBe(403);
  });

  it("refuses Site A's key for Site B, and a key without the Site named", async () => {
    activeKey("alpha-key", "alpha");
    activeKey("beta-key", "beta");
    expect((await call("alpha-key", { token: "site" }, "beta"))?.status).toBe(403);
    expect((await call("beta-key", { token: "site" }, "alpha"))?.status).toBe(403);
    expect((await call("alpha-key", { token: "site" }, null))?.status).toBe(403);
  });

  it("refuses a revoked key once the confirmed one has run out", async () => {
    vi.useFakeTimers();
    try {
      const key = activeKey("alpha-key", "alpha");
      expect(await call("alpha-key", { token: "site" })).toBeNull();
      key.revoke();
      vi.advanceTimersByTime(30_001);
      expect((await call("alpha-key", { token: "site" }))?.status).toBe(403);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a key revoked before it was ever confirmed at once", async () => {
    activeKey("alpha-key", "alpha").revoke();
    expect((await call("alpha-key", { token: "site" }))?.status).toBe(403);
  });

  it("refuses a Site's key and the public token on an operator route, and takes the operator's", async () => {
    activeKey("alpha-key", "alpha");
    expect((await call("alpha-key", { token: "operator" }))?.status).toBe(403);
    expect((await call("public-token", { token: "operator" }))?.status).toBe(403);
    expect(await call("operator-token", { token: "operator" })).toBeNull();
  });

  it("takes either of two active keys of one Site, so a rotation overlaps", async () => {
    activeKey("alpha-old", "alpha");
    const newer = activeKey("alpha-new", "alpha");
    expect(await call("alpha-old", { token: "site" })).toBeNull();
    expect(await call("alpha-new", { token: "site" })).toBeNull();
    newer.revoke();
    resetApiV1SiteKeyCacheForTest();
    expect(await call("alpha-old", { token: "site" })).toBeNull();
    expect((await call("alpha-new", { token: "site" }))?.status).toBe(403);
  });

  it("looks a confirmed key up once, and notes its use once an hour, not per request", async () => {
    activeKey("alpha-key", "alpha", "key-1");
    for (let index = 0; index < 5; index += 1) expect(await call("alpha-key", { token: "site" })).toBeNull();
    expect(mocks.lookups).toBe(1);
    expect(mocks.notes).toEqual(["key-1"]);
  });

  /*
   * A Site's global translations: `/api/v1/tr` without `x-phis-site-key`, which there would select the
   * Site's own catalogue. 0.15.0 refused them (403), and every page outside the source locale with them.
   */
  it("takes a Site's key that names no Site where the route names no class, and nowhere else", async () => {
    activeKey("alpha-key", "alpha");
    const request = new Request("https://core.test/api/v1/tr", {
      method: "POST",
      headers: { "user-agent": "phis-ui/1.0", "x-phis-token": "alpha-key" },
    });
    expect(await guardApiV1(request)).toBeNull();
    expect(await readApiV1TokenMode(request)).toBe("site");

    // A route of class `site` still wants its Site named, and an operator route never takes a Site's key.
    expect((await call("alpha-key", { token: "site" }, null))?.status).toBe(403);
    expect((await call("alpha-key", { token: "operator" }, null))?.status).toBe(403);
    // Naming a Site still has to name the key's own.
    expect((await call("alpha-key", {}, "beta"))?.status).toBe(403);
  });

  it("refuses an unknown or revoked key that names no Site", async () => {
    activeKey("alpha-key", "alpha").revoke();
    expect((await call("alpha-key", {}, null))?.status).toBe(403);
    expect((await call("made-up", {}, null))?.status).toBe(403);
  });

  it("names the mode once per request, for the handler after the guard", async () => {
    activeKey("alpha-key", "alpha");
    const request = new Request("https://core.test/api/v1/tr", {
      headers: { "user-agent": "phis-ui/test", "x-phis-token": "alpha-key", "x-phis-site-key": "alpha" },
    });
    expect(await guardApiV1(request)).toBeNull();
    expect(await readApiV1TokenMode(request)).toBe("site");
    expect(mocks.lookups).toBe(1);
  });
});

/*
 * N2: a key the database does not know is held briefly per address, and an address that keeps bringing
 * unknown keys gets no lookup until its window ends -- without shutting out a caller no proxy vouched for.
 */
describe("keys that are not found", () => {
  const CONFIG = { api: { internalToken: "operator-token", publicToken: "public-token" } };

  const call = (token: string, address: string | null, siteKey = "alpha") => {
    const headers: Record<string, string> = {
      "user-agent": "phis-ui/test", authorization: `Bearer ${token}`, "x-phis-site-key": siteKey,
    };
    if (address) headers["x-forwarded-for"] = address;
    return guardApiV1(new Request("https://core.test/api/v1/site/page", { headers }), { token: "site" });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TRUST_PROXY", "1");
    mocks.getPhisConfigSync.mockReturnValue(CONFIG as PhisConfig);
  });

  it("asks once per window for the same unknown key from the same address", async () => {
    vi.useFakeTimers();
    try {
      for (let index = 0; index < 5; index += 1) expect((await call("stale-key", "198.51.100.20"))?.status).toBe(403);
      expect(mocks.lookups).toBe(1);
      expect((await call("stale-key", "198.51.100.21"))?.status).toBe(403);
      expect(mocks.lookups).toBe(2);

      // Registered meanwhile: taken once the brief window has passed.
      activeKey("stale-key", "alpha");
      vi.advanceTimersByTime(10_001);
      expect(await call("stale-key", "198.51.100.20")).toBeNull();
      expect(mocks.lookups).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops asking for an address that brings many unknown keys, until its window ends", async () => {
    vi.useFakeTimers();
    try {
      activeKey("alpha-key", "alpha");
      for (let index = 0; index < 20; index += 1) await call(`made-up-${index}`, "203.0.113.50");
      expect(mocks.lookups).toBe(20);

      expect((await call("made-up-20", "203.0.113.50"))?.status).toBe(403);
      expect((await call("alpha-key", "203.0.113.50"))?.status).toBe(403);
      expect(mocks.lookups).toBe(20);

      // Another address is not affected.
      expect(await call("alpha-key", "203.0.113.51")).toBeNull();
      expect(mocks.lookups).toBe(21);

      vi.advanceTimersByTime(10_001);
      expect(await call("alpha-key", "203.0.113.50")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a key confirmed before from the cache, also for a held address", async () => {
    activeKey("alpha-key", "alpha");
    expect(await call("alpha-key", "203.0.113.60")).toBeNull();
    for (let index = 0; index < 25; index += 1) await call(`made-up-${index}`, "203.0.113.60");
    expect(await call("alpha-key", "203.0.113.60")).toBeNull();
  });

  it("does not count a caller no trusted proxy names: every such caller shares no address", async () => {
    activeKey("alpha-key", "alpha");
    for (let index = 0; index < 25; index += 1) await call(`made-up-${index}`, null);
    expect(mocks.lookups).toBe(25);
    expect(await call("alpha-key", null)).toBeNull();
  });
});

/*
 * The limit a public caller meets, and the one it must not meet.
 *
 * `/api/v1/tr` was exempt from the rate limit, and the exemption only ever reached a public caller: the
 * internal token is exempt a condition earlier. So the endpoint a mirror answers the world with was the
 * one with no ceiling at all, while the README said every request without internal scope had one.
 *
 * The buckets are process state, so every case here asks from an address of its own.
 */
describe("the rate limit of a public caller", () => {
  const CONFIG = { api: { internalToken: "internal-token", publicToken: "public-token" } };

  const ask = (path: string, token: string, ip: string) => guardApiV1(
    new Request(`https://core.test${path}`, {
      method: "POST",
      headers: { "x-phis-token": token, "user-agent": "phis-server/test", "x-forwarded-for": ip },
    }),
  );

  const askRepeatedly = (path: string, token: string, ip: string, times: number) =>
    Promise.all(Array.from({ length: times }, () => ask(path, token, ip)));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TRUST_PROXY", "1");
    mocks.getPhisConfigSync.mockReturnValue(CONFIG as PhisConfig);
  });

  it("lets a cold installation warm a locale before it refuses one", async () => {
    const answers = await askRepeatedly("/api/v1/tr", "public-token", "203.0.113.1", 120);

    expect(answers.every((answer) => answer === null)).toBe(true);

    const refused = await ask("/api/v1/tr", "public-token", "203.0.113.1");
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get("Retry-After")).toBeTruthy();
  });

  it("refuses an ordinary path sixty requests earlier", async () => {
    const answers = await askRepeatedly("/api/v1/site", "public-token", "203.0.113.2", 60);

    expect(answers.every((answer) => answer === null)).toBe(true);
    expect((await ask("/api/v1/site", "public-token", "203.0.113.2"))?.status).toBe(429);
  });

  it("keeps the batch endpoint's allowance out of every other path's bucket", async () => {
    // Seventy is a locale's worth of Label Sets, and it is also over the ordinary ceiling. Sharing one
    // bucket, the next request to any other path would be refused for requests it never made.
    await askRepeatedly("/api/v1/tr", "public-token", "203.0.113.3", 70);

    expect(await ask("/api/v1/site", "public-token", "203.0.113.3")).toBeNull();
  });

  it("does not count the operator at all", async () => {
    const answers = await askRepeatedly("/api/v1/tr", "internal-token", "203.0.113.4", 200);

    expect(answers.every((answer) => answer === null)).toBe(true);
  });
});

/*
 * A Site's key speaks for every visitor of the Site, so what the form relay marks as a visitor's
 * submission is counted per visitor -- and nothing else it sends is.
 */
describe("the limit on relayed form submissions", () => {
  const CONFIG = { api: { internalToken: "internal-token", publicToken: "public-token" } };

  const relay = (headers: Record<string, string>, token = "alpha-key") => guardApiV1(
    new Request("https://core.test/api/site/threads/messages", {
      method: "POST",
      headers: { "x-phis-token": token, "x-phis-site-key": "alpha", "user-agent": "phis-ui/test", ...headers },
    }),
    { token: "site" },
  );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("TRUST_PROXY", "1");
    mocks.getPhisConfigSync.mockReturnValue(CONFIG as PhisConfig);
    activeKey("alpha-key", "alpha");
  });

  it("counts one session's submissions and refuses the thirty-first in a minute", async () => {
    const visitor = { "x-phis-form-relay": "1", cookie: "phis_session=session-a; other=1" };
    const answers = await Promise.all(Array.from({ length: 30 }, () => relay(visitor)));
    expect(answers.every((answer) => answer === null)).toBe(true);

    const refused = await relay(visitor);
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get("Retry-After")).toBeTruthy();
    // Another visitor of the same Site is not affected.
    expect(await relay({ "x-phis-form-relay": "1", cookie: "phis_session=session-b" })).toBeNull();
  });

  it("counts an anonymous visitor by the address a trusted proxy names", async () => {
    const visitor = { "x-phis-form-relay": "1", "x-forwarded-for": "198.51.100.7" };
    await Promise.all(Array.from({ length: 30 }, () => relay(visitor)));
    expect((await relay(visitor))?.status).toBe(429);
  });

  it("leaves the Site runtime's own requests alone", async () => {
    const answers = await Promise.all(Array.from({ length: 100 }, () => relay({ cookie: "phis_session=session-c" })));
    expect(answers.every((answer) => answer === null)).toBe(true);
  });
});

/*
 * `/api/site/*` authenticates by the session cookie, so a write is only taken from the Site's own pages:
 * what the browser says about where it came from, forwarded by the Site's proxy, decides.
 */
describe("cross-origin writes to /api/site", () => {
  const CONFIG = { api: { internalToken: "internal-token", publicToken: "public-token" } };

  const write = (headers: Record<string, string>, method = "POST", path = "/api/site/groups") => guardApiV1(
    new Request(`https://core.test${path}`, {
      method,
      headers: { "x-phis-token": "alpha-key", "x-phis-site-key": "alpha", "user-agent": "phis-ui/test", ...headers },
    }),
  );

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPhisConfigSync.mockReturnValue(CONFIG as PhisConfig);
    activeKey("alpha-key", "alpha");
  });

  it("takes a write the browser marks as same-origin", async () => {
    expect(await write({ "sec-fetch-site": "same-origin" })).toBeNull();
  });

  it("refuses one from a sibling subdomain or another site", async () => {
    expect((await write({ "sec-fetch-site": "same-site" }))?.status).toBe(403);
    expect((await write({ "sec-fetch-site": "cross-site" }, "DELETE"))?.status).toBe(403);
  });

  it("falls back to the Origin against the host the Site forwarded for", async () => {
    const forwarded = { "x-forwarded-host": "site.test" };
    expect(await write({ ...forwarded, origin: "https://site.test" })).toBeNull();
    expect((await write({ ...forwarded, origin: "https://evil.site.test" }))?.status).toBe(403);
    expect((await write({ ...forwarded, origin: "null" }))?.status).toBe(403);
  });

  it("leaves requests without a browser context, reads and other paths alone", async () => {
    expect(await write({})).toBeNull();
    expect(await write({ "sec-fetch-site": "cross-site" }, "GET")).toBeNull();
    expect(await write({ "sec-fetch-site": "cross-site" }, "POST", "/api/v1/tr")).toBeNull();
  });
});

describe("the crawler filter", () => {
  beforeEach(() => {
    mocks.getPhisConfigSync.mockReturnValue({ api: {} } as PhisConfig);
  });

  const call = (userAgent: string) => guardApiV1(
    new Request("https://core.test/api/v1/site/page", { headers: { "user-agent": userAgent } }),
    { allowMissingToken: true },
  );

  it("lets a CUBOT handset through and still refuses a bot", async () => {
    expect(await call("Mozilla/5.0 (Linux; Android 10; CUBOT X30) Mobile Safari/537.36")).toBeNull();
    expect((await call("Mozilla/5.0 (compatible; Googlebot/2.1)"))?.status).toBe(403);
  });
});
