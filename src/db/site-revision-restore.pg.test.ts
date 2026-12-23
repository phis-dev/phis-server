import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestAsset,
  createPhiTestPageScope,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  withPhiTestClient,
  type PhiTestSite,
} from "../../test/pg/harness";
import { createPhiPageReference, createPhiPageUri } from "../lib/internal-references";
import {
  collectSiteCmsReferences,
  replaceSiteCmsReferencesWithDb,
  SiteCmsDeadReferenceError,
} from "./site-cms-references";
import { restoreSiteRevision } from "./site-revisions";

/**
 * A restore hands the editor a Working Draft, and the next save reads that Draft's metadata. What the
 * restore writes into the row is what decides whether that save succeeds, so it is read back here.
 */
describe("restoring a revision against PostgreSQL", () => {
  let site: PhiTestSite;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("restore");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  async function revision(scopeId: number, draft: { version: number; nextNodeSequence: number } | null) {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.site_page_revisions (page_scope_id, meta_json)
       VALUES ($1, $2::jsonb) RETURNING id`,
      [scopeId, JSON.stringify(draft ? { draft, note: "kept" } : {})],
    );
    return rows[0]!.id;
  }

  it("gives the restored Draft metadata above everything the scope has used", async () => {
    const path = `/pgtest-restore-${Math.random().toString(36).slice(2)}`;
    const scopeId = await createPhiTestPageScope(site, path);
    const old = await revision(scopeId, { version: 2, nextNodeSequence: 5 });
    const published = await revision(scopeId, { version: 7, nextNodeSequence: 40 });
    const pool = await requirePhiTestDatabase();
    await pool.query(
      `UPDATE phis.site_page_scopes SET published_revision_id = $2 WHERE id = $1`,
      [scopeId, published],
    );

    const restored = await restoreSiteRevision(site.id, {
      kind: "page",
      areaMask: 1,
      address: { kind: "path", path },
      revisionId: old,
    });

    const { rows } = await pool.query<{ meta_json: Record<string, unknown> }>(
      `SELECT meta_json FROM phis.site_page_revisions WHERE id = $1`,
      [restored.revisionId],
    );
    // Above the published revision's version and sequence, not the restored one's: the sequence keeps
    // new nodes clear of every instance id the scope has handed out.
    expect(rows[0]!.meta_json).toEqual({ note: "kept", draft: { version: 8, nextNodeSequence: 40 } });
  });

  it("starts a Draft of a scope that never recorded any at version one", async () => {
    const path = `/pgtest-restore-${Math.random().toString(36).slice(2)}`;
    const scopeId = await createPhiTestPageScope(site, path);
    const bare = await revision(scopeId, null);

    const restored = await restoreSiteRevision(site.id, {
      kind: "page",
      areaMask: 1,
      address: { kind: "path", path },
      revisionId: bare,
    });

    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ meta_json: Record<string, unknown> }>(
      `SELECT meta_json FROM phis.site_page_revisions WHERE id = $1`,
      [restored.revisionId],
    );
    expect(rows[0]!.meta_json).toEqual({ draft: { version: 1, nextNodeSequence: 1 } });
  });

  it("restores a revision naming what is gone, indexing what is left", async () => {
    const path = `/pgtest-restore-${Math.random().toString(36).slice(2)}`;
    const scopeId = await createPhiTestPageScope(site, path);
    const assetId = await createPhiTestAsset(site, `pgtest-restore-${scopeId}`);
    const targetId = await createPhiTestPageScope(site, `${path}-target`);
    // A Markdown body names a Page by its `phis:page/` URI; the bare reference is read in a target field only.
    const link = (pageScopeId: number) => `[a](${createPhiPageUri(createPhiPageReference({ kind: "site", pageScopeId }))})`;
    const gonePage = { gone: link(2147483000) };
    const goneAsset = { gone: { assetId: 2147483000 } };
    const tree = { live: { assetId }, page: link(targetId), deadPage: gonePage, deadAsset: goneAsset };
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO phis.site_page_revisions (page_scope_id, tree_json) VALUES ($1, $2::jsonb) RETURNING id`,
      [scopeId, JSON.stringify(tree)],
    );

    const restored = await restoreSiteRevision(site.id, {
      kind: "page",
      areaMask: 1,
      address: { kind: "path", path },
      revisionId: rows[0]!.id,
    });

    const indexed = await pool.query<{ target_asset_id: number | null; target_page_scope_id: number | null }>(
      `SELECT target_asset_id, target_page_scope_id FROM phis.site_cms_references
       WHERE source_revision_id = $1 AND source_scope_id = $2 AND source_kind = 1
       ORDER BY target_kind`,
      [restored.revisionId, scopeId],
    );
    expect(indexed.rows).toEqual([
      { target_asset_id: null, target_page_scope_id: targetId },
      { target_asset_id: assetId, target_page_scope_id: null },
    ]);
    // What a save indexes is not filtered, so it keeps refusing the Page and the Asset that are gone.
    const save = (body: Record<string, unknown>) => withPhiTestClient((client) => replaceSiteCmsReferencesWithDb(client, {
      siteId: site.id,
      sourceKind: 1,
      sourceScopeId: scopeId,
      sourceRevisionId: restored.revisionId,
      references: collectSiteCmsReferences(body, { targetAreaId: 1 }),
    }));
    await expect(save(gonePage)).rejects.toBeInstanceOf(SiteCmsDeadReferenceError);
    await expect(save(goneAsset)).rejects.toThrow("is not owned by this Site Media Space");
  });
});
