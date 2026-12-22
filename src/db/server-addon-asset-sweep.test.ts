import { describe, expect, it, vi } from "vitest";

import { collectOrphanedPhisAddonAssets } from "./maintenance.mts";
import { sweepPhisAddonAssets } from "./server-addon-asset-sweep.mts";

/*
 * What the collection gives up has to be written down before its rows are gone: a key returned and then
 * dropped is an object nothing can name again. That the rows come out this way over real tables is
 * `server-addon-assets-lifecycle.pg.test.ts`.
 */

function poolDouble() {
  const statements: string[] = [];
  const answer = async (text: string, values: unknown[] = []) => {
    statements.push(text.trim());
    const rows = (() => {
      if (text.includes("SELECT sp.site_id")) return [{ site_id: 1, site_key: "acme", addon_id: "@unit/sweep" }];
      if (text.includes("SELECT id FROM phis.media_spaces")) return [{ id: 5 }];
      if (text.includes("information_schema.columns")) return [{ table_name: "offering_assets" }];
      if (text.includes("DELETE FROM phis.media_upload_sessions")) return [{ storage_profile_id: 3, staging_storage_key: "staged" }];
      if (text.includes("SELECT a.id, a.bytes")) return [{ id: 9, bytes: "12" }];
      if (text.includes("DELETE FROM phis.image_asset_variants")) return [{ storage_profile_id: 3, storage_key: "variant" }];
      if (text.includes("DELETE FROM phis.font_asset_subsets")) return [{ storage_profile_id: 3, storage_key: "subset" }];
      if (text.includes("DELETE FROM phis.media_assets")) {
        return [{ id: 9, space_id: 5, bytes: "12", storage_profile_id: 3, storage_key: "original" }];
      }
      if (text.includes("INSERT INTO phis.media_discarded_objects")) {
        return (values[2] as string[]).map((key) => ({ id: key, storage_profile_id: 3, storage_key: key }));
      }
      return [];
    })();
    return { rows, rowCount: rows.length };
  };
  const client = { query: vi.fn(answer), release: vi.fn() };
  const pool = { query: vi.fn(answer), connect: vi.fn(async () => client) };
  return { pool: pool as never, statements };
}

describe("the collection of an Add-on's unlinked files", () => {
  it("notes renditions, font cuts, the file and expired staging keys in one transaction", async () => {
    const { pool, statements } = poolDouble();
    const swept = await sweepPhisAddonAssets(pool, { addonId: "@unit/sweep", siteId: 1, siteKey: "acme" });
    expect(swept.objects.map((object) => object.storageKey).sort()).toEqual(["original", "staged", "subset", "variant"]);
    expect(swept).toMatchObject({ orphaned: 1, expired: 1, bytesReleased: 12 });
    const commit = statements.indexOf("COMMIT");
    const notes = statements.flatMap((text, index) => text.startsWith("INSERT INTO phis.media_discarded_objects") ? [index] : []);
    expect(notes).toHaveLength(2);
    expect(notes.every((index) => index > statements.indexOf("BEGIN") && index < commit)).toBe(true);
  });

  it("hands what it noted to the caller's drain", async () => {
    const { pool } = poolDouble();
    const drain = vi.fn(async (_input: { siteId: number; siteKey: string; objects: { storageKey: string }[] }) => 0);
    await collectOrphanedPhisAddonAssets(pool, { drain });
    expect(drain).toHaveBeenCalledTimes(1);
    expect(drain.mock.calls[0]![0]).toMatchObject({ siteId: 1, siteKey: "acme" });
    expect(drain.mock.calls[0]![0].objects).toHaveLength(4);
  });
});
