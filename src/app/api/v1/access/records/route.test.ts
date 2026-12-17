import { beforeEach, describe, expect, it, vi } from "vitest";

import { PhisAccessFieldBit } from "@phis/contracts/access-log";

const state = vi.hoisted(() => ({
  site: { moduleActive: true, hasGrant: true, grantFields: 0, hostname: "example.test", sourceId: 7, siteId: 1,
    settings: { burstAddressPerMinute: 2, burstPrefixPerMinute: 1000 } } as Record<string, unknown>,
  stored: new Set<string>(),
  ingested: [] as unknown[],
  logs: [] as { event: string; meta: Record<string, unknown> }[],
}));

vi.mock("next/server", () => ({
  NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) },
}));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null }));
vi.mock("@/lib/site-context", () => ({ requireSiteFromRequest: async () => ({ id: 1, key: "site" }) }));
vi.mock("@/lib/site-access-log", () => ({ loadPhisAccessSiteState: async () => state.site }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null }));
vi.mock("@/lib/helpers/request", () => ({
  requireJsonObjectBody: async (request: { body: Record<string, unknown> }) => ({ ok: true, body: request.body }),
}));
vi.mock("@/lib/log", () => ({
  logRuntimeEvent: (_level: string, event: string, input: { meta: Record<string, unknown> }) => state.logs.push({ event, meta: input.meta }),
}));
vi.mock("@/db/access-records", () => ({
  isPhisAccessRecording: () => true,
  readPhisAccessVisitorSalts: async () => new Map(),
  ensurePhisAccessSiteSource: async () => 7,
  hasPhisAccessBatch: async (_db: unknown, _source: number, batchId: string) => state.stored.has(batchId),
  ingestPhisAccessBatch: async (input: { batchId: string; records: unknown[] }) => {
    if (state.stored.has(input.batchId)) return "duplicate";
    state.stored.add(input.batchId);
    state.ingested.push(...input.records);
    return "accepted";
  },
}));

import { POST } from "./route";
import { createPhisAccessBurstTracker } from "@/lib/access-records/burst";

const TRACKER_KEY = Symbol.for("phis.access-records.burst-tracker");

function raw(ts: number, address = "198.51.100.7") {
  return {
    ts, host: "example.test", method: "GET", path: "/", status: 200, clientAddress: address, userAgent: "Mozilla/5.0 Chrome/131",
    language: null, referrer: null, gpc: false, navigation: false, locale: "en",
  };
}

function post(batchId: string, records: unknown[]) {
  return POST({ body: { batchId, origin: "1", dropped: 0, records } } as never) as unknown as Promise<{ body: { status: string } }>;
}

/** The start of the minute before the current one: past, inside Core's window, and a whole minute long. */
const lastMinute = () => Math.floor((Date.now() - 60_000) / 60_000) * 60_000;

const ID = (n: number) => `6f1c2d9e-0000-4000-8000-00000000000${n}`;

beforeEach(() => {
  (globalThis as Record<symbol, unknown>)[TRACKER_KEY] = createPhisAccessBurstTracker();
  state.stored.clear();
  state.ingested.length = 0;
  state.logs.length = 0;
  state.site.grantFields = 0;
});

describe("POST /api/v1/access/records, the burst count", () => {
  it("counts a batch once: the same batchId sent again is answered duplicate and adds nothing", async () => {
    // Inside one past minute, so the three records share it however the clock stands.
    const now = lastMinute() + 1000;
    // Two records per send with a threshold of 2 a minute: one send is no burst, a second counted send would be.
    const records = [raw(now), raw(now + 100)];
    expect((await post(ID(1), records)).body.status).toBe("accepted");
    expect((await post(ID(1), records)).body.status).toBe("duplicate");
    expect(state.ingested).toHaveLength(2);
    expect(state.ingested.every((record) => ((record as { flags: number }).flags & 64) === 0)).toBe(true);
    // A new batch of one more record does pass the threshold, so the repeat did not count.
    await post(ID(2), [raw(now + 300)]);
    expect(state.ingested.some((record) => ((record as { flags: number }).flags & 64) !== 0)).toBe(true);
  });

  it("counts a late record in the minute it was made", async () => {
    const minute = Math.floor((Date.now() - 6 * 60_000) / 60_000) * 60_000;
    // Three records in three different past minutes, sent together: none is a burst at 2 a minute.
    await post(ID(1), [raw(minute + 1000), raw(minute + 61_000), raw(minute + 121_000)]);
    expect(state.ingested.every((record) => ((record as { flags: number }).flags & 64) === 0)).toBe(true);
  });
});

describe("POST /api/v1/access/records, the access.burst log", () => {
  const burst = (now: number, gpc = false) => [0, 1, 2].map((i) => ({ ...raw(now + i), gpc }));

  it("carries the prefix only where it is stored for the record", async () => {
    state.site.grantFields = PhisAccessFieldBit.ipPrefix;
    await post(ID(1), burst(lastMinute() + 1000));
    expect(state.logs.find((entry) => entry.event === "access.burst")?.meta).toMatchObject({ prefix: "198.51.100.0/24" });
  });

  it("logs counts and window only without a grant for the prefix, and without it under GPC", async () => {
    await post(ID(1), burst(lastMinute() + 1000));
    const withoutGrant = state.logs.find((entry) => entry.event === "access.burst")!;
    expect(withoutGrant.meta).not.toHaveProperty("prefix");
    expect(withoutGrant.meta).toMatchObject({ kind: "address", window: "1m", count: 3 });

    (globalThis as Record<symbol, unknown>)[TRACKER_KEY] = createPhisAccessBurstTracker();
    state.logs.length = 0;
    state.site.grantFields = PhisAccessFieldBit.ipPrefix;
    await post(ID(2), burst(lastMinute() + 1000, true));
    expect(state.logs.find((entry) => entry.event === "access.burst")?.meta).not.toHaveProperty("prefix");
  });
});
