import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const db = vi.hoisted(() => ({
  markers: [] as Array<{ site_id: number; marker: string }>,
  configReads: 0,
  /** Holds the next Site config read until released, as a slow query would. */
  holdConfigRead: null as null | Promise<void>,
  publicBaseUrl: "https://before.invalid",
}));

vi.mock("@/lib/db", () => ({
  getPool: () => ({
    query: async (sql: string) => {
      if (sql.includes("phis.site_read_marker")) return { rows: db.markers };
      db.configReads += 1;
      // The row as the query saw it when it ran, before it is held back.
      const row = {
        id: 5, hostname: "five.invalid", public_base_url: db.publicBaseUrl, mail_from: "", mail_from_name: "",
        support_email: "", contact_recipient: "", customer_number_prefix: null, form_guard_secret: "",
      };
      if (db.holdConfigRead) await db.holdConfigRead;
      return { rows: [row] };
    },
  }),
}));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: () => undefined, normalizeLogThrowable: (error: unknown) => error }));

import {
  isPhisSiteCacheReadCurrent,
  notePhisSiteCacheInvalidation,
  PHIS_SITE_CACHE_CHECK_MS,
  readPhisSiteCacheGeneration,
  refreshPhisSiteCachesIfStale,
} from "./site-cache-signal";
import { clearSiteConfigCache, getSiteConfigBySiteId } from "./site-config";

// Far ahead of the clock, so the reads below (which look at Date.now()) never find a look due.
let now = Date.now() + 3_600_000;
const look = async () => {
  now += PHIS_SITE_CACHE_CHECK_MS + 1;
  await refreshPhisSiteCachesIfStale(now);
};

beforeEach(async () => {
  db.markers = [{ site_id: 5, marker: "1" }, { site_id: 6, marker: "1" }];
  db.configReads = 0;
  db.holdConfigRead = null;
  db.publicBaseUrl = "https://before.invalid";
  await look();
  clearSiteConfigCache();
});

/*
 * N1: a cache read that started before the latest invalidation of its Site is answered but not kept, so
 * a slow read cannot put back the row as it was before the change.
 */
describe("Site cache generations", () => {
  it("counts an invalidation per Site, and one of every Site for all of them", () => {
    const startedAt = readPhisSiteCacheGeneration();
    notePhisSiteCacheInvalidation([5]);
    expect(isPhisSiteCacheReadCurrent(5, startedAt)).toBe(false);
    expect(isPhisSiteCacheReadCurrent(6, startedAt)).toBe(true);
    expect(isPhisSiteCacheReadCurrent(5, readPhisSiteCacheGeneration())).toBe(true);

    notePhisSiteCacheInvalidation();
    expect(isPhisSiteCacheReadCurrent(6, startedAt)).toBe(false);
  });

  it("counts the Sites whose marker moved at a look, and only those", async () => {
    const startedAt = readPhisSiteCacheGeneration();
    db.markers = [{ site_id: 5, marker: "2" }, { site_id: 6, marker: "1" }];
    await look();
    expect(isPhisSiteCacheReadCurrent(5, startedAt)).toBe(false);
    expect(isPhisSiteCacheReadCurrent(6, startedAt)).toBe(true);
  });

  it("does not keep a Site config read that the Site's marker overtook", async () => {
    let release!: () => void;
    db.holdConfigRead = new Promise((resolve) => { release = resolve; });
    const slow = getSiteConfigBySiteId(5);
    await vi.waitFor(() => expect(db.configReads).toBe(1));

    // Another process changes the Site; a concurrent request's look drops Site 5 while the read is held.
    db.publicBaseUrl = "https://after.invalid";
    db.markers = [{ site_id: 5, marker: "2" }, { site_id: 6, marker: "1" }];
    await look();
    release();
    expect((await slow)?.publicBaseUrl).toBe("https://before.invalid");

    db.holdConfigRead = null;
    expect((await getSiteConfigBySiteId(5))?.publicBaseUrl).toBe("https://after.invalid");
    expect(db.configReads).toBe(2);
    expect((await getSiteConfigBySiteId(5))?.publicBaseUrl).toBe("https://after.invalid");
    expect(db.configReads).toBe(2);
  });

  it("does not keep a read that a writer in this process overtook", async () => {
    let release!: () => void;
    db.holdConfigRead = new Promise((resolve) => { release = resolve; });
    const slow = getSiteConfigBySiteId(5);
    await vi.waitFor(() => expect(db.configReads).toBe(1));

    db.publicBaseUrl = "https://after.invalid";
    clearSiteConfigCache(5);
    release();
    await slow;

    db.holdConfigRead = null;
    expect((await getSiteConfigBySiteId(5))?.publicBaseUrl).toBe("https://after.invalid");
    expect(db.configReads).toBe(2);
  });

  it("keeps a read nothing overtook", async () => {
    await getSiteConfigBySiteId(5);
    await getSiteConfigBySiteId(5);
    expect(db.configReads).toBe(1);
  });
});
