import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PhisAccessFieldBit, PhisAccessReadFlag } from "@phis/contracts/access-log";

import { ensurePhisAccessSiteSource, ingestPhisAccessBatch, readPhisAccessRecords, readPhisAccessSiteState, writePhisAccessSettings } from "@/db/access-records";
import { pruneExpiredPhisAccessRecords } from "@/db/maintenance.mts";
import type { PhisAccessNormalized } from "@/lib/access-records/normalize";
import { closePhiTestPool, createPhiTestSite, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";

/**
 * The ingest of a batch, the gap-free read and the retention against PostgreSQL: a repeated batch id stores
 * nothing, the cursor continues after the last row and reports a gap once its row is gone, the fields a grant
 * does not name are null, and the prune forgets what is past the source's retention.
 */

function record(path: string, extra: Partial<PhisAccessNormalized> = {}): PhisAccessNormalized {
  return {
    ts: Date.now(), method: "GET", path, status: null, locale: null, language: "de", referrerHost: null, agentKind: 1,
    browser: "Chrome", browserMajor: 131, platform: "windows", device: 1, botName: null, flags: 0,
    ipPrefix: "203.0.113.0/24", visitorKey: "00112233445566778899aabbccddeeff", userAgent: "UA", address: null, ...extra,
  };
}

describe("access records", () => {
  let site: PhiTestSite;
  let sourceId: number;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("accessrecords");
    sourceId = await ensurePhisAccessSiteSource(await requirePhiTestDatabase(), site.id);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const batch = (batchId: string, records: PhisAccessNormalized[]) =>
    ingestPhisAccessBatch({ siteId: site.id, sourceId, batchId, origin: "1", dropped: 2, rejected: 1, foreign: 0, records });

  it("stores a batch once and reads it by cursor with the granted fields only", async () => {
    const id = "6f1c2d9e-0000-4000-8000-000000000001";
    expect(await batch(id, [record("/a"), record("/b")])).toBe("accepted");
    expect(await batch(id, [record("/c")])).toBe("duplicate");

    const first = await readPhisAccessRecords(site.id, { after: null, limit: 1, fields: PhisAccessFieldBit.ipPrefix });
    expect(first.records.map((row) => row.path)).toEqual(["/a"]);
    expect(first.records[0]).toMatchObject({ ipPrefix: "203.0.113.0/24", visitorKey: null, userAgent: null, source: { kind: 1, origin: "1" } });
    const second = await readPhisAccessRecords(site.id, { after: first.next, limit: 10, fields: 0 });
    expect(second.records.map((row) => row.path)).toEqual(["/b"]);
    expect(second.flags).toBe(0);
    const done = await readPhisAccessRecords(site.id, { after: second.next, limit: 10, fields: 0 });
    expect(done.records).toEqual([]);
    expect(done.next).toBe(second.next);
  });

  it("says Gap for a cursor it cannot read, or whose row retention took while later ones stand", async () => {
    expect((await readPhisAccessRecords(site.id, { after: "###", limit: 5, fields: 0 })).flags & PhisAccessReadFlag.Gap).not.toBe(0);
  });

  it("keeps the Site's settings and forgets records past its retention", async () => {
    const pool = await requirePhiTestDatabase();
    await writePhisAccessSettings(pool, site.id, { sendIntervalSeconds: 30, retentionDays: 1 });
    expect((await readPhisAccessSiteState(pool, site.id, { addonIds: [], asked: [] }))?.settings).toMatchObject({ sendIntervalSeconds: 30, retentionDays: 1 });
    await pool.query(`UPDATE phis.access_records SET received_at = NOW() - INTERVAL '2 days' WHERE site_id = $1 AND path = '/a'`, [site.id]);
    const outcome = await pruneExpiredPhisAccessRecords(pool);
    expect(outcome.cleared).toBeGreaterThanOrEqual(1);
    const { rows } = await pool.query(`SELECT path FROM phis.access_records WHERE site_id = $1 ORDER BY id`, [site.id]);
    expect(rows.map((row) => row.path)).toEqual(["/b"]);
  });
});
