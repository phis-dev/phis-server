import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPhiDraftCmsInstanceId, PhiCmsStatus } from "@phis/contracts/cms";
import { createPhiPageReference } from "@phis/contracts/references";

import {
  closePhiTestPool,
  createPhiTestAsset,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../../test/pg/harness";
import { saveSiteNavigationDraftRevision, publishSiteNavigationRevision } from "@/db/site-navigation";
import {
  getSiteCurrentPageDraft,
  publishSiteAreaModulesRevision,
  publishSitePageRevision,
  saveSiteAreaModulesDraftRevision,
  saveSitePageDraftRevision,
} from "@/db/site-pages";
import { publishSiteThemeRevision, saveSiteThemeDraftRevision } from "@/db/site-theme";
import { publishSiteWidgetContent, readSiteWidgetContentRowsWithDb } from "@/db/site-widget-content";
import { validateCmsAreaModulesWriteInput, validateCmsPageWriteInput } from "@/lib/cms/write-validation";
import { getPool } from "@/lib/db";
import { applySitePageMetaPatch } from "@/lib/site-cms-write-route";
import { applyPhisSiteImport } from "./apply";
import { revertPhisSiteArea, selectPhisSiteTheme } from "./area";
import { buildPhisModulePackages, readPhisSiteTransferFile, stringifyPhisSiteTransfer, type PhisSiteTransferPart } from "./format";
import { planPhisSiteImport } from "./plan";
import { readPhisSiteImportTarget, readPhisSiteSnapshot } from "./snapshot";

/**
 * `phis site export|import` end to end on two pgtest Sites: a Page with bound content that links an
 * Asset and another Page, a Navigation item pointing at it, a Module selection and a Theme with a Logo.
 * The second Site holds a copy of the Asset under the same folder and name and nothing else.
 */

const packages = buildPhisModulePackages([{ name: "@phis/pgtest-transfer", spec: "1.0.0" }]);
const ALL: PhisSiteTransferPart[] = ["settings", "theme", "modules", "structure", "pages", "navigation", "translations"];

async function folder(site: PhiTestSite, name: string) {
  const { rows } = await getPool().query<{ id: number }>(
    "INSERT INTO phis.media_folders (site_id, space_id, name) VALUES ($1, $2, $3) RETURNING id",
    [site.id, site.siteSpaceId, name],
  );
  return rows[0]!.id;
}

async function assetIn(site: PhiTestSite, folderId: number, key: string) {
  const id = await createPhiTestAsset(site, `${site.key}-${key}`);
  await getPool().query("UPDATE phis.media_assets SET folder_id = $2, original_name = $3 WHERE id = $1", [id, folderId, `${key}.png`]);
  return id;
}

function page(path: string, extra: Record<string, unknown> = {}) {
  return {
    area: "public",
    path,
    sourcePreset: null,
    page: {
      status: PhiCmsStatus.Published,
      flags: 0,
      visibilityMask: 1,
      contentRootLayoutNodeId: null,
      layoutConfig: {},
    },
    overlays: [],
    layoutNodes: [],
    contentWidgets: [],
    controllerSettings: [],
    ...extra,
  };
}

async function savePage(siteId: number, payload: Record<string, unknown>) {
  const validated = validateCmsPageWriteInput(payload);
  if (!validated.ok) throw new Error(`${validated.error} ${(validated.details ?? []).join(" ")}`);
  // As the Builder's route does: the title and description become the Site's messages first.
  const withMeta = await applySitePageMetaPatch({ siteId, sourceLocale: "en", pageInput: validated.value });
  return saveSitePageDraftRevision(siteId, withMeta.value, { createdByUserId: null });
}

describe("site export and import against PostgreSQL", () => {
  let source: PhiTestSite;
  let target: PhiTestSite;
  let sourceAsset: number;
  let targetAsset: number;
  let contactScope: number;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    source = await createPhiTestSite("transfer-source");
    target = await createPhiTestSite("transfer-target");
    sourceAsset = await assetIn(source, await folder(source, "Brand"), "logo");
    targetAsset = await assetIn(target, await folder(target, "Brand"), "logo");

    // A Page others link to.
    await savePage(source.id, page("/contact"));
    await publishSitePageRevision(source.id, { areaMask: 1, address: { kind: "path", path: "/contact" } });
    const { rows } = await getPool().query<{ id: number }>(
      "SELECT id FROM phis.site_page_scopes WHERE site_id = $1 AND path = '/contact'",
      [source.id],
    );
    contactScope = rows[0]!.id;

    // A Page with a Layout and a bound Markdown Widget, made the Builder's way: a Draft first, then ids.
    const first = await savePage(source.id, page("/about"));
    const layout = createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: first.revisionId, sequence: 1 });
    const widget = createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: first.revisionId, sequence: 2 });
    const markdown = `See [contact](phis:page/${createPhiPageReference({ kind: "site", pageScopeId: contactScope })}) ` +
      `and ![logo](phis:asset/${sourceAsset}).`;
    await savePage(source.id, page("/about", {
      draft: { revisionId: first.revisionId, version: first.draft.version, nextNodeSequence: 3 },
      pageMeta: { title: "About us", description: null },
      page: {
        status: PhiCmsStatus.Published,
        flags: 0,
        visibilityMask: 1,
        contentRootLayoutNodeId: layout,
        layoutConfig: {},
      },
      layoutNodes: [{
        id: layout,
        parentLayoutNodeId: null,
        widgetType: "@phis/ui/modules/core/layouts/flex-vertical",
        slotIndex: 0,
        config: { logoAssetId: sourceAsset },
      }],
      contentWidgets: [{
        id: widget,
        parentLayoutNodeId: layout,
        widgetType: "@phis/ui/modules/core/widgets/markdown",
        slotIndex: 0,
        config: { markdown },
        contentBinding: { storage: "markdown", sourceField: "markdown" },
      }],
    }));
    await publishSitePageRevision(source.id, { areaMask: 1, address: { kind: "path", path: "/about" } });
    const content = await readSiteWidgetContentRowsWithDb(getPool(), source.id, [widget]);
    const row = content.get(widget)!;
    await publishSiteWidgetContent({ siteId: source.id, contentId: row.id, versionId: row.currentVersionId! });

    // A Navigation item that links /contact, minted under the Navigation's own first Draft.
    const nav = await saveSiteNavigationDraftRevision(source.id, {
      key: "public:header",
      overlay: { navKey: "public:header", itemOverrides: [], customItems: [], tombstones: [] },
      nextNodeSequence: 1,
    });
    const item = createPhiDraftCmsInstanceId({ domain: "navigation", draftRevisionId: nav.revisionId, sequence: 1 });
    await saveSiteNavigationDraftRevision(source.id, {
      key: "public:header",
      overlay: {
        navKey: "public:header",
        itemOverrides: [],
        tombstones: [],
        customItems: [{
          id: item,
          kind: "link",
          label: "Contact",
          target: { kind: "page", reference: createPhiPageReference({ kind: "site", pageScopeId: contactScope }) },
          placement: { index: 0, parentId: null },
        }],
      },
      nextNodeSequence: 2,
    });
    await publishSiteNavigationRevision(source.id, { key: "public:header" });

    // A Module selection and a Theme whose Logo is the Asset.
    const modules = validateCmsAreaModulesWriteInput({
      area: "public",
      config: { modules: { runtimeModules: ["@phis/ui/modules/search", "@phis/pgtest-transfer/modules/x"], seed: [], mediaSpaces: {}, threadKinds: [], authUiProviderModuleId: null } },
    });
    if (!modules.ok) throw new Error(modules.error);
    await saveSiteAreaModulesDraftRevision(source.id, modules.value, { createdByUserId: null });
    await publishSiteAreaModulesRevision(source.id, { areaMask: 1 });
    await saveSiteThemeDraftRevision(source.id, {
      key: "default",
      label: "Default",
      theme: { brand: { logo: { light: { assetId: sourceAsset, url: `/api/site/media/${sourceAsset}/content?r=1` } } } },
    });
    await publishSiteThemeRevision(source.id, { key: "default" });
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const siteOf = (site: PhiTestSite) => ({ id: site.id, key: site.key, sourceLocale: "en" });

  it("exports deterministically, without the Site's id, and reads its own file back", async () => {
    const first = await readPhisSiteSnapshot(getPool(), siteOf(source), ALL, packages);
    const second = await readPhisSiteSnapshot(getPool(), siteOf(source), ALL, packages);
    const text = stringifyPhisSiteTransfer(first);
    expect(stringifyPhisSiteTransfer(second)).toBe(text);
    // The Site's key is its name and address here, which only the settings part carries.
    const { settings: _settings, ...rest } = first.parts;
    void _settings;
    expect(stringifyPhisSiteTransfer({ ...first, parts: rest })).not.toContain(source.key);
    expect(text).not.toContain(`"siteId"`);
    expect(readPhisSiteTransferFile(JSON.parse(text))).toEqual(JSON.parse(text));
    expect(first.references.assets[String(sourceAsset)]).toMatchObject({ space: "site", folder: "Brand", name: "logo.png" });
    expect(first.references.pages[String(contactScope)]).toEqual({ area: "public", path: "/contact" });
    const about = first.parts.pages!.pages.find((entry) => entry.path === "/about")!;
    expect(about.meta.title).toBe("About us");
    expect(Object.values(about.content)).toEqual([expect.objectContaining({ storage: "markdown", published: true })]);
    expect(JSON.stringify(about.tree)).not.toContain("titleMsgId");
  });

  it("plans the same Site's own file as unchanged", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ALL, packages);
    const plan = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(source), file, ALL, packages), {
      parts: ALL, dryRun: true, publish: false, force: false,
    });
    expect(plan.report.blockers).toEqual([]);
    expect(plan.report.scopes.filter((scope) => scope.action !== "unchanged")).toEqual([]);
  });

  it("refuses an import whose Modules the target is not built with, and one from other packages unless forced", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["modules"], packages);
    const other = buildPhisModulePackages([{ name: "@phis/else", spec: "1.0.0" }]);
    const target0 = await readPhisSiteImportTarget(getPool(), siteOf(target), file, ["modules"], other);
    const plan = planPhisSiteImport(file, target0, { parts: ["modules"], dryRun: true, publish: false, force: false });
    expect(plan.report.missingModules).toEqual(["@phis/pgtest-transfer/modules/x"]);
    expect(plan.report.modulePackages.matches).toBe(false);
    expect(plan.report.ready).toBe(false);
    const forced = planPhisSiteImport(file, target0, { parts: ["modules"], dryRun: true, publish: false, force: true });
    expect(forced.report.blockers).toHaveLength(1);
  });

  it("names a reference the target cannot map", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["theme"], packages);
    const renamed = { ...file, references: { ...file.references, assets: { [String(sourceAsset)]: { space: "site", folder: "Brand", name: "missing.png", checksum: null } } } };
    const plan = planPhisSiteImport(renamed, await readPhisSiteImportTarget(getPool(), siteOf(target), renamed, ["theme"], packages), {
      parts: ["theme"], dryRun: true, publish: false, force: false,
    });
    expect(plan.report.unresolved).toEqual([expect.objectContaining({ kind: "asset", sourceId: sourceAsset, reason: "missing" })]);
    expect(plan.report.ready).toBe(false);
  });

  it("imports into another Site with references mapped and node ids minted there, as Drafts or published", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ALL, packages);
    const parts = ALL.filter((part) => part !== "settings");
    const plan = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(target), file, parts, packages), {
      parts, dryRun: false, publish: true, force: false,
    });
    expect(plan.report.blockers).toEqual([]);
    expect(plan.report.scopes.find((scope) => scope.scope === "page:public/about")?.action).toBe("create");
    const result = await applyPhisSiteImport(siteOf(target), file, plan, { kind: "operator" });
    expect(result.applied.map((entry) => entry.scope)).toEqual(expect.arrayContaining([
      "theme:default", "modules:public", "page:public/about", "page:public/contact", "navigation:public:header", "translations",
    ]));

    const pool = getPool();
    const { rows: scopes } = await pool.query<{ id: number; path: string; published_revision_id: number | null }>(
      "SELECT id, path, published_revision_id FROM phis.site_page_scopes WHERE site_id = $1 ORDER BY path",
      [target.id],
    );
    const contact = scopes.find((scope) => scope.path === "/contact")!;
    const about = scopes.find((scope) => scope.path === "/about")!;
    expect(about.published_revision_id).not.toBeNull();
    const { rows: [revision] } = await pool.query<{ tree_json: { layoutNodes: Array<{ id: string; config: Record<string, unknown> }>; contentWidgets: Array<{ id: string }> } }>(
      "SELECT tree_json FROM phis.site_page_revisions WHERE id = $1",
      [about.published_revision_id],
    );
    expect(revision!.tree_json.layoutNodes[0]!.config.logoAssetId).toBe(targetAsset);
    // The node ids are the target's own, minted under its Draft.
    const sourceAbout = file.parts.pages!.pages.find((entry) => entry.path === "/about")!;
    expect(revision!.tree_json.contentWidgets[0]!.id).not.toBe((sourceAbout.tree.contentWidgets as Array<{ id: string }>)[0]!.id);
    const widgetId = revision!.tree_json.contentWidgets[0]!.id;
    const { rows: [content] } = await pool.query<{ msg: string; published: boolean }>(
      `SELECT m.msg, c.published_version_id IS NOT NULL AS published
       FROM phis.site_content c
       JOIN phis.site_content_version_text t ON t.version_id = c.current_version_id
       JOIN phis.tr_site_msg m ON m.id = t.msg_id
       WHERE c.site_id = $1 AND c.instance_id = $2`,
      [target.id, widgetId],
    );
    expect(content!.published).toBe(true);
    expect(content!.msg).toContain(`phis:asset/${targetAsset}`);
    expect(content!.msg).toContain(`phis:page/${createPhiPageReference({ kind: "site", pageScopeId: contact.id })}`);
    const draft = await getSiteCurrentPageDraft(target.id, { areaMask: 1, address: { kind: "path", path: "/about" } });
    expect(draft).toBeNull();

    const { rows: [nav] } = await pool.query<{ tree_json: { customItems: Array<{ target: { reference: string } }> } }>(
      `SELECT r.tree_json FROM phis.site_nav_scopes s JOIN phis.site_nav_revisions r ON r.id = s.published_revision_id
       WHERE s.site_id = $1 AND s.key = 'public:header'`,
      [target.id],
    );
    expect(nav!.tree_json.customItems[0]!.target.reference).toBe(createPhiPageReference({ kind: "site", pageScopeId: contact.id }));
    const { rows: [site] } = await pool.query<{ theme: { brand: { logo: { light: { assetId: number; url: string } } } } }>(
      "SELECT theme FROM phis.sites WHERE id = $1",
      [target.id],
    );
    expect(site!.theme.brand.logo.light).toEqual({ assetId: targetAsset, url: `/api/site/media/${targetAsset}/content?r=1` });

    // The target's own export, imported back into it, changes nothing.
    const own = await readPhisSiteSnapshot(pool, siteOf(target), parts, packages);
    const again = planPhisSiteImport(own, await readPhisSiteImportTarget(pool, siteOf(target), own, parts, packages), {
      parts, dryRun: true, publish: false, force: false,
    });
    expect(again.report.scopes.filter((scope) => scope.action !== "unchanged")).toEqual([]);
  });

  it("lands as Drafts without publish, and refuses to overwrite an open Draft unless forced", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["pages"], packages);
    const plan = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(target), file, ["pages"], packages), {
      parts: ["pages"], dryRun: false, publish: false, force: false,
    });
    await applyPhisSiteImport(siteOf(target), file, plan, { kind: "operator" });
    const draft = await getSiteCurrentPageDraft(target.id, { areaMask: 1, address: { kind: "path", path: "/about" } });
    expect(draft).not.toBeNull();

    const blocked = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(target), file, ["pages"], packages), {
      parts: ["pages"], dryRun: false, publish: false, force: false,
    });
    expect(blocked.report.openDrafts).toContain("page:public/about");
    expect(blocked.report.ready).toBe(false);
  });

  it("switches to a stored Theme and takes an Area's Module selection back to an earlier revision", async () => {
    await saveSiteThemeDraftRevision(source.id, { key: "dark", label: "Dark", theme: { palette: { mode: "dark" } } });
    await publishSiteThemeRevision(source.id, { key: "dark" });
    await selectPhisSiteTheme(siteOf(source), "default", { kind: "operator" });
    const theme = async () => (await getPool().query<{ theme: Record<string, unknown> }>(
      "SELECT theme FROM phis.sites WHERE id = $1", [source.id])).rows[0]!.theme;
    expect(await theme()).toHaveProperty("brand");
    await saveSiteThemeDraftRevision(source.id, { key: "default", label: "Default", theme: { palette: {} } });
    await expect(selectPhisSiteTheme(siteOf(source), "default", { kind: "operator" })).rejects.toThrow(/open Working Draft/);
    await expect(selectPhisSiteTheme(siteOf(source), "none", { kind: "operator" })).rejects.toThrow(/no published Theme/);

    const { rows: [scope] } = await getPool().query<{ published_modules_revision_id: number }>(
      "SELECT published_modules_revision_id FROM phis.site_area_scopes WHERE site_id = $1 AND area_id = 1",
      [source.id],
    );
    const earlier = scope!.published_modules_revision_id;
    const changed = validateCmsAreaModulesWriteInput({ area: "public", config: { modules: { runtimeModules: [], seed: [], mediaSpaces: {}, threadKinds: [], authUiProviderModuleId: null } } });
    if (!changed.ok) throw new Error(changed.error);
    await saveSiteAreaModulesDraftRevision(source.id, changed.value, { createdByUserId: null });
    await publishSiteAreaModulesRevision(source.id, { areaMask: 1 });
    const reverted = await revertPhisSiteArea(siteOf(source), "public", earlier, true, { kind: "operator" });
    expect(reverted).toMatchObject({ part: "modules", restoredFromRevisionId: earlier, published: true });
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["modules"], packages);
    expect((file.parts.modules!.areas.public!.config.modules as { runtimeModules: string[] }).runtimeModules)
      .toContain("@phis/pgtest-transfer/modules/x");
  });

  it("carries settings only when asked, adding locales and never the address", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["settings"], packages);
    expect(Object.keys(file.parts.settings!)).not.toContain("hostname");
    const edited = { ...file, parts: { settings: { ...file.parts.settings!, name: "Imported", timeZone: "Europe/Zurich" } } };
    const plan = planPhisSiteImport(edited, await readPhisSiteImportTarget(getPool(), siteOf(target), edited, ["settings"], packages), {
      parts: ["settings"], dryRun: false, publish: false, force: false,
    });
    await applyPhisSiteImport(siteOf(target), edited, plan, { kind: "operator" });
    const { rows: [row] } = await getPool().query<{ name: string; time_zone: string; hostname: string }>(
      "SELECT name, time_zone, hostname FROM phis.sites WHERE id = $1",
      [target.id],
    );
    expect(row).toEqual({ name: "Imported", time_zone: "Europe/Zurich", hostname: `${target.key}.invalid` });
  });
});
