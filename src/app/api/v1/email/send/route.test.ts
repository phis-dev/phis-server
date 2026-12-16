import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhisConfig } from "@/lib/config-core";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  getPhisConfigSync: vi.fn(),
  notify: vi.fn(),
  sites: new Map<string, { id: number; key: string }>([
    ["alpha", { id: 1, key: "alpha" }],
    ["beta", { id: 2, key: "beta" }],
  ]),
}));

vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getPhisConfigSync: mocks.getPhisConfigSync,
}));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
// "alpha-key" is Site alpha's key and nothing else is a key; `siteKey: null` finds it as alpha's.
vi.mock("@/db/site-credentials.mts", () => ({
  findPhisSiteCredentialWithDb: async (_db: unknown, input: { siteKey: string | null; secretHash: Buffer }) =>
    (input.siteKey === null || input.siteKey === "alpha") && input.secretHash.equals(createHash("sha256").update("alpha-key").digest())
      ? { id: "key-1", siteId: 1 }
      : null,
  notePhisSiteCredentialUseWithDb: async () => undefined,
}));
vi.mock("@/lib/notifications/enqueue", () => ({ notifyPhiPerson: mocks.notify }));
vi.mock("@/db/sites", () => ({ getSiteByKey: async (key: string) => mocks.sites.get(key) ?? null }));
vi.mock("@/lib/site-context", () => ({
  resolveSiteFromHeaders: async (headers: Headers) => mocks.sites.get(headers.get("x-phis-site-key") ?? "") ?? null,
}));

import { POST } from "./route";

const send = (token: string, body: unknown, siteKey: string | null = "alpha") => POST(new Request("https://core.test/api/v1/email/send", {
  method: "POST",
  headers: {
    "user-agent": "phis-ui/test", "x-phis-token": token, "content-type": "application/json",
    ...(siteKey ? { "x-phis-site-key": siteKey } : {}),
  },
  body: JSON.stringify(body),
}));

const message = { body: { to: "ada@example.test", subject: "Hello", text: "Hi." } };

/** With a Site's key a mail is that Site's, from its own sender; a free sender is the operator's. */
describe("POST /api/v1/email/send", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPhisConfigSync.mockReturnValue({ api: { internalToken: "operator-token", disableRateLimit: true } } as PhisConfig);
    mocks.notify.mockResolvedValue(77);
  });

  it("sends a Site's mail from the Site's own sender with its key", async () => {
    const response = await send("alpha-key", message);
    expect(response.status).toBe(200);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      siteId: 1, occasion: "verbatim", params: expect.objectContaining({ from: "" }),
    }));
  });

  it("refuses a free from with a Site's key", async () => {
    const response = await send("alpha-key", { body: { ...message.body, from: "ceo@bank.test" } });
    expect(response.status).toBe(403);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("refuses a Site's key sending for another Site, by header or by body", async () => {
    expect((await send("alpha-key", message, "beta")).status).toBe(403);
    expect((await send("alpha-key", { ...message, siteKey: "beta" })).status).toBe(403);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("refuses a Site's key that names no Site, also with the Site in the body", async () => {
    expect((await send("alpha-key", message, null)).status).toBe(403);
    expect((await send("alpha-key", { ...message, siteKey: "alpha" }, null)).status).toBe(403);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("lets the operator name the Site and a free sender", async () => {
    const response = await send("operator-token", { ...message, siteKey: "beta", body: { ...message.body, from: "news@beta.test" } });
    expect(response.status).toBe(200);
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      siteId: 2, params: expect.objectContaining({ from: "news@beta.test" }),
    }));
  });

  it("refuses no token and an unknown one", async () => {
    expect((await send("wrong", message)).status).toBe(403);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
