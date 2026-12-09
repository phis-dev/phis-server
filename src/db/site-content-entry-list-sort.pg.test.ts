import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { listSiteContentEntriesForEditor, saveSiteContentEntryDraft } from "./site-content-entries";

describe("The editor's entry list sorts by a whitelisted key against PostgreSQL", () => {
  let site: PhiTestSite;

  beforeAll(async () => {
    await dropPhiTestSites();
    site = await createPhiTestSite("entry-list-sort");
    const pool = await requirePhiTestDatabase();
    const firstUser = await createPhiTestUser(site);
    const secondUser = await createPhiTestUser(site);
    const rows: Array<[string, string, number | null, string | null]> = [
      ["banana", "Banana", secondUser, "2026-02-01T00:00:00Z"],
      ["apple", "apple", firstUser, "2026-03-01T00:00:00Z"],
      ["cherry", "Cherry", null, null],
    ];
    for (const [slug, title, authorUserId, publishedAt] of rows) {
      const saved = await saveSiteContentEntryDraft({ kind: "news", siteId: site.id, slug, title, content: slug });
      if (!saved.ok) throw new Error(`Could not save ${slug}.`);
      await pool.query(
        `UPDATE phis.site_content SET author_user_id = $2, published_at = $3 WHERE site_id = $1 AND slug = $4`,
        [site.id, authorUserId, publishedAt, slug],
      );
    }
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const list = async (sort?: { key: string | null; order: string | null }) =>
    (await listSiteContentEntriesForEditor({ kind: "news", siteId: site.id, locale: "en", page: 1, pageSize: 25, sort })).rows;

  it("sorts by title regardless of case, in both directions", async () => {
    expect((await list({ key: "title", order: "ascend" })).map((row) => row.slug)).toEqual(["apple", "banana", "cherry"]);
    expect((await list({ key: "title", order: "descend" })).map((row) => row.slug)).toEqual(["cherry", "banana", "apple"]);
  });

  it("sorts by the author's displayed name, entries without one last", async () => {
    expect((await list({ key: "author", order: "ascend" })).map((row) => row.slug)).toEqual(["apple", "banana", "cherry"]);
    expect((await list({ key: "author", order: "descend" })).map((row) => row.slug)).toEqual(["banana", "apple", "cherry"]);
  });

  it("sorts by publication date, unpublished entries last", async () => {
    expect((await list({ key: "publishedAt", order: "ascend" })).map((row) => row.slug)).toEqual(["banana", "apple", "cherry"]);
    expect((await list({ key: "publishedAt", order: "descend" })).map((row) => row.slug)).toEqual(["apple", "banana", "cherry"]);
  });

  it("sorts by category label and expiry, entries without one last", async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`UPDATE phis.site_content SET expires_at = '2026-06-01T00:00:00Z' WHERE site_id = $1 AND slug = 'banana'`, [site.id]);
    await pool.query(`UPDATE phis.site_content SET expires_at = '2026-05-01T00:00:00Z' WHERE site_id = $1 AND slug = 'apple'`, [site.id]);
    expect((await list({ key: "expiresAt", order: "ascend" })).map((row) => row.slug)).toEqual(["apple", "banana", "cherry"]);
    expect((await list({ key: "expiresAt", order: "descend" })).map((row) => row.slug)).toEqual(["banana", "apple", "cherry"]);
    // No category is filed in this fixture: the key is accepted and the id breaks the tie.
    expect((await list({ key: "category", order: "ascend" })).map((row) => row.slug)).toHaveLength(3);
  });

  it("ignores a sort key it does not know", async () => {
    expect(await list({ key: "c.id; DROP TABLE x", order: "descend" })).toHaveLength(3);
  });
});
