import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhisConfig } from "@/lib/config-core";

vi.mock("server-only", () => ({}));

/*
 * Who may ask `/api/v1/tr`, with the real token guard in front of the route: the Site's key, `x-phis-site-key`
 * and the store the answer comes from. Only the database and the translation store are replaced.
 *
 * 0.15.0 answered a Site's *global* translations with 403: the Site sends its own key without the Site
 * header -- the header would select the Site's own catalogue -- and the guard knew a Site's key only
 * together with that header. Every page in a locale other than the source, and the Admin Area, failed with
 * it, while the source locale never asked.
 */

const mocks = vi.hoisted(() => ({
  getPhisConfigSync: vi.fn(),
  global: vi.fn(),
  site: vi.fn(),
  stored: vi.fn(),
  storedGlobal: vi.fn(),
  /** SHA-256 hex of each active key -> its Site, as `phis.site_credentials` holds them. */
  keys: new Map<string, string>(),
  sites: new Map<string, { id: number; key: string; sourceLocale: string }>([
    ["alpha", { id: 1, key: "alpha", sourceLocale: "en" }],
    ["beta", { id: 2, key: "beta", sourceLocale: "en" }],
  ]),
}));

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getPhisConfigSync: mocks.getPhisConfigSync,
  getPhisConfig: async () => mocks.getPhisConfigSync(),
}));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
// `siteKey: null` finds the key as whichever Site's it is, as the query does by its unique digest.
vi.mock("@/db/site-credentials.mts", () => ({
  findPhisSiteCredentialWithDb: async (_db: unknown, input: { siteKey: string | null; secretHash: Buffer }) => {
    const owner = mocks.keys.get(input.secretHash.toString("hex"));
    return owner && (input.siteKey === null || input.siteKey === owner)
      ? { id: `key-${owner}`, siteId: mocks.sites.get(owner)!.id }
      : null;
  },
  notePhisSiteCredentialUseWithDb: async () => undefined,
}));
vi.mock("@/lib/site-context", () => ({
  resolveSiteFromHeaders: async (headers: Headers) =>
    mocks.sites.get(headers.get("x-phis-site-key")?.trim().toLowerCase() ?? "") ?? null,
}));
vi.mock("@/lib/translation-locale-options", () => ({
  getConfiguredTranslationSupportedLocalesSync: () => ["en", "de"],
}));
vi.mock("@/lib/translations", () => ({
  trackTranslationStandIns: async <T,>(work: () => Promise<T>) => ({ value: await work(), standIn: false }),
  translateWithCache: async (input: { msg: string }) => (await mocks.global([input.msg], input))[0],
  translateBatchWithCache: async (input: { msgs: string[] }) => mocks.global(input.msgs, input),
  translateSiteTextsWithCache: async (input: { msgs: string[] }) => mocks.site(input.msgs, input),
  readStoredGlobalTranslations: async (input: { msgs: string[] }) => mocks.storedGlobal(input.msgs, input),
  readStoredSiteTranslations: async (input: { msgs: string[] }) => mocks.stored(input.msgs, input),
}));

const { POST } = await import("./route");
const { resetApiV1SiteKeyCacheForTest } = await import("@/lib/api-v1-guard");

function ask(token: string, body: Record<string, unknown>, siteKey: string | null = null) {
  const headers: Record<string, string> = {
    "user-agent": "phis-ui/1.0",
    "content-type": "application/json",
    "x-phis-token": token,
  };
  if (siteKey) headers["x-phis-site-key"] = siteKey;
  return POST(new Request("https://core.test/api/v1/tr", { method: "POST", headers, body: JSON.stringify(body) }));
}

describe("POST /api/v1/tr with a Site's key", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetApiV1SiteKeyCacheForTest();
    mocks.keys.clear();
    mocks.keys.set(sha256("alpha-key"), "alpha");
    mocks.getPhisConfigSync.mockReturnValue({
      api: { internalToken: "operator-token", publicToken: "public-token" },
      translation: {},
    } as unknown as PhisConfig);
    mocks.global.mockImplementation(async (msgs: string[]) => msgs.map((msg) => `global:${msg}`));
    mocks.site.mockImplementation(async (msgs: string[]) => msgs.map((msg) => `site:${msg}`));
  });

  it("answers a global translation, one and a batch, from the global store", async () => {
    const single = await ask("alpha-key", { locale: "de", msg: "Save", ctx: "Web UI label" });
    expect(single.status).toBe(200);
    expect(await single.json()).toEqual({ translation: "global:Save" });

    const batch = await ask("alpha-key", { locale: "de", msgs: ["Save", "Cancel"], ctx: "Web UI label" });
    expect(batch.status).toBe(200);
    expect(await batch.json()).toEqual({ translations: ["global:Save", "global:Cancel"] });
    // A Site is part of the platform: what it asks for that the store lacks is translated and kept.
    expect(mocks.global).toHaveBeenLastCalledWith(["Save", "Cancel"], expect.objectContaining({ write: "extend" }));
    expect(mocks.site).not.toHaveBeenCalled();
  });

  it("answers the Site's own translations where the request names its Site", async () => {
    const response = await ask("alpha-key", { locale: "de", msgs: ["Welcome"] }, "alpha");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ translations: ["site:Welcome"] });
    expect(mocks.site).toHaveBeenCalledWith(["Welcome"], expect.objectContaining({ siteId: 1 }));
    expect(mocks.global).not.toHaveBeenCalled();
  });

  it("answers what the Site's store holds and asks nobody else where the batch says stored", async () => {
    mocks.stored.mockResolvedValue(["Haftung", null]);
    const response = await ask("alpha-key", { locale: "de", msgs: ["Liability", "Scope"], format: "html", stored: true }, "alpha");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ translations: ["Haftung", null] });
    expect(mocks.stored).toHaveBeenCalledWith(["Liability", "Scope"], expect.objectContaining({ siteId: 1, locale: "de", format: "html" }));
    expect(mocks.site).not.toHaveBeenCalled();
    expect(mocks.global).not.toHaveBeenCalled();
  });

  it("holds nothing for a locale the installation does not translate", async () => {
    const response = await ask("alpha-key", { locale: "fr", msgs: ["Scope"], stored: true }, "alpha");
    expect(await response.json()).toEqual({ translations: [null] });
  });

  it("answers stored from the global store where the batch names no Site", async () => {
    mocks.storedGlobal.mockResolvedValue(["Geltungsbereich", null]);
    const response = await ask("alpha-key", { locale: "de", msgs: ["Scope", "Liability"], sourceLocale: "en", stored: true });
    expect(await response.json()).toEqual({ translations: ["Geltungsbereich", null] });
    expect(mocks.storedGlobal).toHaveBeenCalledWith(["Scope", "Liability"], expect.objectContaining({ locale: "de", write: "extend" }));
    expect(mocks.stored).not.toHaveBeenCalled();
    expect(mocks.global).not.toHaveBeenCalled();
  });

  it("refuses stored for a foreign text of the global store, for a single message and as anything but a boolean", async () => {
    expect((await ask("alpha-key", { locale: "de", msgs: ["Portée"], sourceLocale: "fr", stored: true })).status).toBe(400);
    expect((await ask("alpha-key", { locale: "de", msg: "Scope", stored: true }, "alpha")).status).toBe(400);
    expect((await ask("alpha-key", { locale: "de", msgs: ["Scope"], stored: "yes" }, "alpha")).status).toBe(400);
    expect(mocks.stored).not.toHaveBeenCalled();
    expect(mocks.storedGlobal).not.toHaveBeenCalled();
    expect(mocks.site).not.toHaveBeenCalled();
    expect(mocks.global).not.toHaveBeenCalled();
  });

  it("refuses a Site's key naming another Site, a revoked key and an unknown one", async () => {
    expect((await ask("alpha-key", { locale: "de", msgs: ["Welcome"] }, "beta")).status).toBe(403);
    mocks.keys.clear();
    resetApiV1SiteKeyCacheForTest();
    expect((await ask("alpha-key", { locale: "de", msgs: ["Save"] })).status).toBe(403);
    expect((await ask("made-up", { locale: "de", msgs: ["Save"] })).status).toBe(403);
    expect(mocks.global).not.toHaveBeenCalled();
    expect(mocks.site).not.toHaveBeenCalled();
  });
});
