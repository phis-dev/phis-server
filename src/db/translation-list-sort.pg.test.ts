import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import {
  ensureSiteMessageId,
  listSiteTranslationEditorRows,
  listSiteTranslationRows,
  upsertSiteTranslationForSite,
} from "./translations";

describe("Site translation lists sort and carry the last use against PostgreSQL", () => {
  let site: PhiTestSite;
  const ids: number[] = [];

  beforeAll(async () => {
    await dropPhiTestSites();
    site = await createPhiTestSite("tr-list-sort");
    const pool = await requirePhiTestDatabase();
    for (const [source, translation] of [["Banana", "B-de"], ["Apple", "A-de"], ["Cherry", "C-de"]]) {
      const msgId = await ensureSiteMessageId(site.id, source, "");
      ids.push(msgId);
      await upsertSiteTranslationForSite({ siteId: site.id, msgId, locale: "de", translation });
    }
    await pool.query(
      `INSERT INTO phis.tr_site_msg_usage (msg_id, last_used_on) VALUES ($1, '2026-01-05'), ($2, '2026-03-01')`,
      [ids[0], ids[1]],
    );
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const base = () => ({ siteId: site.id, locale: "de", page: 1, pageSize: 25 });

  it("sorts by source in both directions with the id as tiebreaker", async () => {
    const asc = await listSiteTranslationRows({ ...base(), sort: { key: "source", order: "ascend" } });
    expect(asc.rows.map((row) => row.source)).toEqual(["Apple", "Banana", "Cherry"]);
    const desc = await listSiteTranslationRows({ ...base(), sort: { key: "source", order: "descend" } });
    expect(desc.rows.map((row) => row.source)).toEqual(["Cherry", "Banana", "Apple"]);
  });

  it("carries the last use as a date, null where none was noted, and sorts by it", async () => {
    const result = await listSiteTranslationRows({ ...base(), sort: { key: "lastUsedOn", order: "descend" } });
    expect(result.rows.map((row) => [row.source, row.lastUsedOn])).toEqual([
      ["Apple", "2026-03-01"],
      ["Banana", "2026-01-05"],
      ["Cherry", null],
    ]);
    const editor = await listSiteTranslationEditorRows({ ...base(), sort: { key: "lastUsedOn", order: "ascend" } });
    expect(editor.rows.map((row) => row.lastUsedOn)).toEqual(["2026-01-05", "2026-03-01", null]);
  });

  it("ignores a sort key it does not know", async () => {
    const result = await listSiteTranslationRows({ ...base(), sort: { key: "msg.id; DROP TABLE x", order: "descend" } });
    expect(result.rows).toHaveLength(3);
  });
});
