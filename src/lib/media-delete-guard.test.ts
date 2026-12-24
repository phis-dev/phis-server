import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MediaAssetRecord } from "@/db/media";

const mocks = vi.hoisted(() => ({
  getPool: vi.fn(),
  productIds: vi.fn(),
  addonRows: vi.fn(),
  moduleRows: vi.fn(),
  installed: {} as Record<string, { flags: number; manifest: unknown }>,
}));

vi.mock("@/lib/db", () => ({ getPool: mocks.getPool }));
vi.mock("@/db/products.mts", () => ({ listProductIdsWithImage: mocks.productIds }));
vi.mock("@/db/server-addon-media-references.mts", () => ({ listPhisAddonRowsReferencingMediaAsset: mocks.addonRows }));
vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: () => mocks.installed }));
vi.mock("@/lib/site-module-media-delete-guard", () => ({ collectInstalledModuleMediaAssetReferences: mocks.moduleRows }));

import { collectMediaAssetDeleteReferences } from "./media-delete-guard";

type Row = {
  source_kind: number;
  source_scope_id: number;
  source_revision_id: number | null;
  source_location: string;
  target_area_id: number | null;
  page_path: string | null;
  source_area_id: number | null;
};

function row(overrides: Partial<Row> = {}): Row {
  return {
    source_kind: 1,
    source_scope_id: 18,
    source_revision_id: 190,
    source_location: "/contentWidgets/0/config/markdown@15",
    target_area_id: null,
    page_path: "/kontakt",
    source_area_id: null,
    ...overrides,
  };
}

function pool(rows: Row[] = []) {
  const statements: { text: string; values: readonly unknown[] }[] = [];
  mocks.getPool.mockReturnValue({
    query: async (text: string, values?: readonly unknown[]) => {
      statements.push({ text, values: values ?? [] });
      return { rows };
    },
  });
  return statements;
}

const asset = (overrides: Partial<MediaAssetRecord> = {}) =>
  ({ id: 9, siteId: 31, ...overrides }) as MediaAssetRecord;

beforeEach(() => {
  mocks.getPool.mockReset();
  mocks.productIds.mockReset().mockResolvedValue([]);
  mocks.addonRows.mockReset().mockResolvedValue([]);
  mocks.moduleRows.mockReset().mockResolvedValue([]);
  mocks.installed = {};
});

const assetReference = (name: string, onDelete: "cascade" | "setNull" = "setNull") =>
  ({ name, references: "core.mediaAsset", nullable: true, onDelete });

function installAddons() {
  mocks.installed = {
    "@acme/shop": {
      flags: 1,
      manifest: {
        addonId: "@acme/shop",
        packageName: "@acme/shop-addon",
        schema: {
          version: 1,
          tables: [
            {
              name: "offerings",
              siteScoped: true,
              primaryKey: ["id"],
              columns: [
                { name: "id", type: "identity" },
                assetReference("cover_asset_id"),
                { name: "owner", references: "core.user", nullable: true, onDelete: "setNull" },
                { name: "title", type: "text" },
              ],
              // Slots get a link table of Core's beside them; it is not a column here and is not counted.
              assets: [{ name: "image", cardinality: "one" }],
            },
            {
              name: "gallery",
              siteScoped: true,
              primaryKey: ["offering_id", "position"],
              columns: [
                { name: "offering_id", references: { table: "offerings" }, onDelete: "cascade" },
                { name: "position", type: "integer" },
                assetReference("asset_id", "cascade"),
              ],
            },
          ],
        },
      },
    },
    // Switched off, and still holding rows that point at the Asset.
    "@acme/off": {
      flags: 0,
      manifest: {
        addonId: "@acme/off",
        packageName: "@acme/off",
        schema: { version: 1, tables: [{ name: "logos", siteScoped: true, primaryKey: ["id"], columns: [{ name: "id", type: "identity" }, assetReference("logo")] }] },
      },
    },
    "@acme/tableless": { flags: 1, manifest: { addonId: "@acme/tableless", packageName: "@acme/tableless" } },
  };
}

/*
 * The guard behind `media_asset_in_use`. It decides whether an Asset may go, so it must name every
 * source that still points at it -- and no source that only appears to. The second half is why the
 * revision pointers are read: a discarded Working Draft takes its revision but leaves its index rows,
 * and this is the reader that can tell the difference.
 */
describe("The Asset delete guard", () => {
  it("reports an installed Module media name with its package and key", async () => {
    pool();
    mocks.moduleRows.mockResolvedValue([{ siteKey: "example", packageName: "@acme/pictures", key: "icon" }]);
    expect(await collectMediaAssetDeleteReferences(31, asset())).toEqual([
      expect.objectContaining({ scope: "module", module: { packageName: "@acme/pictures", key: "icon" }, matchedValue: "9" }),
    ]);
    expect(mocks.moduleRows).toHaveBeenCalledWith(31, 9, mocks.getPool());
  });
  it("asks for this Site's references to this Asset alone", async () => {
    const statements = pool();
    await collectMediaAssetDeleteReferences(31, asset());
    expect(statements[0].values).toEqual([31, 9]);
    expect(statements[0].text).toMatch(/WHERE ref\.site_id = \$1 AND ref\.target_asset_id = \$2/u);
  });

  it("refuses to answer for an Asset of another Site", async () => {
    const statements = pool([row()]);
    await expect(collectMediaAssetDeleteReferences(31, asset({ siteId: 32 }))).resolves.toEqual([]);
    await expect(collectMediaAssetDeleteReferences(0, asset())).resolves.toEqual([]);
    expect(statements).toHaveLength(0);
  });

  it("disregards a row whose revision the Scope no longer points at", async () => {
    const statements = pool();
    await collectMediaAssetDeleteReferences(31, asset());
    const text = statements[0].text;
    // Page, Navigation, Area and Theme each against their own Scope's two pointers. An Area's Module
    // pointers are not among them: a Modules revision holds no reference.
    expect(text).toMatch(/ref\.source_kind = 1 AND ref\.source_revision_id IN \(\s*page_scope\.published_revision_id, page_scope\.working_draft_revision_id,\s*page_scope\.submitted_revision_id\)/u);
    expect(text).toMatch(/ref\.source_kind = 2 AND ref\.source_revision_id IN \(\s*nav_scope\.published_revision_id, nav_scope\.working_draft_revision_id,\s*nav_scope\.submitted_revision_id\)/u);
    expect(text).toMatch(/ref\.source_kind = 4 AND ref\.source_revision_id IN \(\s*area_scope\.published_revision_id, area_scope\.working_draft_revision_id,\s*area_scope\.submitted_revision_id\)/u);
    expect(text).toMatch(/ref\.source_kind = 5 AND ref\.source_revision_id IN \(\s*theme_scope\.published_revision_id, theme_scope\.working_draft_revision_id,\s*theme_scope\.submitted_revision_id\)/u);
    expect(text).toMatch(/LEFT JOIN phis\.site_nav_scopes nav_scope/u);
  });

  it("keeps a Content row and a row that names no revision at all", async () => {
    const statements = pool();
    await collectMediaAssetDeleteReferences(31, asset());
    // A Content row's revision is a content version, not a Scope revision, and the orphan collector
    // already removes those rows when a discarded Draft leaves the content unreferenced.
    expect(statements[0].text).toMatch(/ref\.source_revision_id IS NULL\s*\n\s*OR ref\.source_kind = 3/u);
  });

  it("names the source each blocking reference sits in", async () => {
    pool([
      row({ source_kind: 1, source_scope_id: 18, page_path: "/kontakt", target_area_id: 1 }),
      row({ source_kind: 2, source_scope_id: 3, page_path: null, target_area_id: 1 }),
      row({ source_kind: 3, source_scope_id: 19, page_path: null }),
      row({ source_kind: 4, source_scope_id: 11, page_path: null, source_area_id: 2 }),
    ]);
    const references = await collectMediaAssetDeleteReferences(31, asset());
    expect(references.map((entry) => entry.scope)).toEqual(["page", "navigation", "content", "area"]);
    expect(references[0]).toMatchObject({ pageId: 18, pagePath: "/kontakt", areaMask: 1, contentId: null });
    expect(references[2]).toMatchObject({ pageId: null, contentId: 19 });
    // An Asset reference carries no target Area, so an Area source is named by its own Scope's Area.
    expect(references[3]).toMatchObject({ areaMask: 2, pageId: null, contentId: null });
  });

  it("reports the location as the reference's own field path", async () => {
    pool([row({ source_location: "/regions/0/config/logoAssetUri", source_revision_id: 184 })]);
    const [reference] = await collectMediaAssetDeleteReferences(31, asset());
    expect(reference).toMatchObject({
      fieldPath: "/regions/0/config/logoAssetUri",
      contentVersionId: 184,
      matchType: "assetId",
      matchedValue: "9",
    });
  });

  it("names a product that wears the Asset as its picture, by the product's id", async () => {
    pool([row({ source_kind: 1 })]);
    mocks.productIds.mockResolvedValue(["@phis/shop:cover-shop"]);
    const references = await collectMediaAssetDeleteReferences(31, asset());
    expect(mocks.productIds).toHaveBeenCalledWith(expect.anything(), 31, 9);
    expect(references.map((entry) => entry.scope)).toEqual(["page", "product"]);
    expect(references[1]).toMatchObject({
      scope: "product", fieldPath: "@phis/shop:cover-shop", matchType: "assetId", matchedValue: "9", pageId: null, contentId: null,
    });
  });

  it("asks no one for an Asset of another Site", async () => {
    pool();
    installAddons();
    await collectMediaAssetDeleteReferences(31, asset({ siteId: 32 }));
    expect(mocks.productIds).not.toHaveBeenCalled();
    expect(mocks.addonRows).not.toHaveBeenCalled();
  });

  it("asks after every core.mediaAsset column of every installed Add-on, enabled or not, and no other", async () => {
    pool();
    installAddons();
    await collectMediaAssetDeleteReferences(31, asset());
    expect(mocks.addonRows).toHaveBeenCalledTimes(1);
    const [, input] = mocks.addonRows.mock.calls[0]!;
    expect(input).toMatchObject({ siteId: 31, assetId: 9 });
    expect(input.columns).toEqual([
      { addonId: "@acme/shop", packageName: "@acme/shop-addon", schemaName: "phis_addon_acme_shop", table: "offerings", column: "cover_asset_id", primaryKey: ["id"] },
      { addonId: "@acme/shop", packageName: "@acme/shop-addon", schemaName: "phis_addon_acme_shop", table: "gallery", column: "asset_id", primaryKey: ["offering_id", "position"] },
      { addonId: "@acme/off", packageName: "@acme/off", schemaName: "phis_addon_acme_off", table: "logos", column: "logo", primaryKey: ["id"] },
    ]);
  });

  it("names a row of an Add-on that points at the Asset, by Add-on, table, column and key", async () => {
    pool([row({ source_kind: 1 })]);
    installAddons();
    mocks.productIds.mockResolvedValue(["@acme/shop:cover-shop"]);
    const source = { addonId: "@acme/shop", packageName: "@acme/shop-addon", schemaName: "phis_addon_acme_shop", table: "gallery", column: "asset_id", primaryKey: ["offering_id", "position"] };
    mocks.addonRows.mockResolvedValue([{ source, rowId: "12,3" }]);
    const references = await collectMediaAssetDeleteReferences(31, asset());
    expect(references.map((entry) => entry.scope)).toEqual(["page", "product", "addon"]);
    expect(references[0]!.addon).toBeNull();
    expect(references[1]!.addon).toBeNull();
    expect(references[2]).toMatchObject({
      scope: "addon",
      fieldPath: "gallery.asset_id",
      matchType: "assetId",
      matchedValue: "9",
      pageId: null,
      contentId: null,
      addon: { addonId: "@acme/shop", packageName: "@acme/shop-addon", table: "gallery", column: "asset_id", rowId: "12,3" },
    });
  });
});
