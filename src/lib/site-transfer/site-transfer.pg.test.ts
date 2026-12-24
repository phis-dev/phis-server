import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createPhiDraftCmsInstanceId, createPhiPresetCmsInstanceId, PhiCmsStatus } from "@phis/contracts/cms";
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
  publishSiteAreaRevision,
  publishSitePageRevision,
  saveSiteAreaDraftRevision,
  saveSiteAreaModulesDraftRevision,
  saveSitePageDraftRevision,
} from "@/db/site-pages";
import { publishSiteThemeRevision, saveSiteThemeDraftRevision } from "@/db/site-theme";
import {
  publishSiteWidgetContents,
  readSiteWidgetContentRowsWithDb,
  saveSiteWidgetContent,
  withdrawSiteWidgetContent,
} from "@/db/site-widget-content";
import {
  validateCmsAreaModulesWriteInput,
  validateCmsAreaPresetWriteInput,
  validateCmsPageWriteInput,
} from "@/lib/cms/write-validation";
import { getPool } from "@/lib/db";
import { applySitePageMetaPatch } from "@/lib/site-cms-write-route";
import { applyPhisSiteImport, PhisSiteImportError, validatePhisSiteImportTrees } from "./apply";
import { revertPhisSiteArea, selectPhisSiteTheme } from "./area";
import {
  buildPhisModulePackages,
  narrowPhisSiteTransferFile,
  patchPhisAreaNode,
  pickPhisSiteTransferScopes,
  readPhisSiteTransferFile,
  stringifyPhisSiteTransfer,
  type PhisSiteTransferPart,
} from "@phis/contracts/site-transfer";
import { planPhisSiteImport, type PhisSiteImportPlan } from "./plan";
import { readPhisSiteImportTarget, readPhisSiteSnapshot } from "./snapshot";

/**
 * `phis site export|import` end to end on two pgtest Sites: a Page with bound content that links an
 * Asset and another Page, a Navigation item pointing at it, a Module selection and a Theme with a Logo.
 * The second Site holds a copy of the Asset under the same folder and name and nothing else.
 */

// The real functions, counted: what an import publishes goes live in one call.
vi.mock("@/db/site-widget-content", async (original) => {
  const actual = await original<typeof import("@/db/site-widget-content")>();
  return { ...actual, publishSiteWidgetContents: vi.fn(actual.publishSiteWidgetContents) };
});

const packages = buildPhisModulePackages([{ name: "@phis/pgtest-transfer", version: "1.0.0" }]);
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
    await publishSitePageRevision(source.id, { texts: { mode: "none" }, areaMask: 1, address: { kind: "path", path: "/contact" } });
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
    await publishSitePageRevision(source.id, { texts: { mode: "none" }, areaMask: 1, address: { kind: "path", path: "/about" } });
    const content = await readSiteWidgetContentRowsWithDb(getPool(), source.id, [widget]);
    const row = content.get(widget)!;
    await publishSiteWidgetContents({ siteId: source.id, items: [{ contentId: row.id, versionId: row.currentVersionId! }] });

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
      parts: ALL, dryRun: true, publish: false, force: false, ignoreModuleFingerprint: false,
    });
    expect(plan.report.blockers).toEqual([]);
    expect(plan.report.scopes.filter((scope) => scope.action !== "unchanged")).toEqual([]);
  });

  it("refuses an import whose Modules the target is not built with, and one from other packages unless forced", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["modules"], packages);
    const other = buildPhisModulePackages([{ name: "@phis/else", version: "1.0.0" }]);
    const target0 = await readPhisSiteImportTarget(getPool(), siteOf(target), file, ["modules"], other);
    const plan = planPhisSiteImport(file, target0, { parts: ["modules"], dryRun: true, publish: false, force: false, ignoreModuleFingerprint: false });
    expect(plan.report.missingModules).toEqual(["@phis/pgtest-transfer/modules/x"]);
    expect(plan.report.modulePackages.matches).toBe(false);
    expect(plan.report.ready).toBe(false);
    // --force is about open Drafts, not packages: it does not lift the fingerprint.
    const forced = planPhisSiteImport(file, target0, { parts: ["modules"], dryRun: true, publish: false, force: true, ignoreModuleFingerprint: false });
    expect(forced.report.blockers).toHaveLength(2);
    const ignored = planPhisSiteImport(file, target0, { parts: ["modules"], dryRun: true, publish: false, force: false, ignoreModuleFingerprint: true });
    expect(ignored.report.blockers).toHaveLength(1);
    expect(ignored.report.ignoreModuleFingerprint).toBe(true);
  });

  it("names a reference the target cannot map", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["theme"], packages);
    const renamed = { ...file, references: { ...file.references, assets: { [String(sourceAsset)]: { space: "site", folder: "Brand", name: "missing.png", checksum: null } } } };
    const plan = planPhisSiteImport(renamed, await readPhisSiteImportTarget(getPool(), siteOf(target), renamed, ["theme"], packages), {
      parts: ["theme"], dryRun: true, publish: false, force: false, ignoreModuleFingerprint: false,
    });
    expect(plan.report.unresolved).toEqual([expect.objectContaining({ kind: "asset", sourceId: sourceAsset, reason: "missing" })]);
    expect(plan.report.ready).toBe(false);
  });

  it("imports into another Site with references mapped and node ids minted there, as Drafts or published", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ALL, packages);
    const parts = ALL.filter((part) => part !== "settings");
    const plan = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(target), file, parts, packages), {
      parts, dryRun: false, publish: true, force: false, ignoreModuleFingerprint: false,
    });
    expect(plan.report.blockers).toEqual([]);
    expect(plan.report.scopes.find((scope) => scope.scope === "pages:public/about")?.action).toBe("create");
    const result = await applyPhisSiteImport(siteOf(target), file, plan, { kind: "operator" });
    expect(result.applied.map((entry) => entry.scope)).toEqual(expect.arrayContaining([
      "theme:default", "modules:public", "pages:public/about", "pages:public/contact", "navigation:public:header", null,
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
      parts, dryRun: true, publish: false, force: false, ignoreModuleFingerprint: false,
    });
    expect(again.report.scopes.filter((scope) => scope.action !== "unchanged")).toEqual([]);
  });

  it("publishes all the content it wrote in one call", async () => {
    const fresh = await createPhiTestSite("transfer-content");
    await assetIn(fresh, await folder(fresh, "Brand"), "logo");
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["pages"], packages);
    const about = file.parts.pages!.pages.find((entry) => entry.path === "/about")!;
    const twice = {
      ...file,
      parts: { pages: { version: 2 as const, contents: [], pages: [...file.parts.pages!.pages, { ...about, path: "/about-two" }] } },
    };
    const plan = planPhisSiteImport(twice, await readPhisSiteImportTarget(getPool(), siteOf(fresh), twice, ["pages"], packages), {
      parts: ["pages"], dryRun: false, publish: true, force: false, ignoreModuleFingerprint: false,
    });
    vi.mocked(publishSiteWidgetContents).mockClear();
    await applyPhisSiteImport(siteOf(fresh), twice, plan, { kind: "operator" });
    expect(vi.mocked(publishSiteWidgetContents).mock.calls.map(([input]) => input.items.length)).toEqual([2]);
    const { rows } = await getPool().query<{ published: boolean }>(
      "SELECT published_version_id = current_version_id AS published FROM phis.site_content WHERE site_id = $1", [fresh.id]);
    expect(rows).toEqual([{ published: true }, { published: true }]);
  });

  const contentOf = async (site: PhiTestSite) => (await getPool().query<{ published: boolean; withdrawn: boolean }>(
    "SELECT published_version_id IS NOT NULL AS published, (flags & 1) <> 0 AS withdrawn FROM phis.site_content WHERE site_id = $1",
    [site.id],
  )).rows;
  const publishAbout = async (site: PhiTestSite) => {
    const open = (await getSiteCurrentPageDraft(site.id, { areaMask: 1, address: { kind: "path", path: "/about" } }))!;
    await publishSitePageRevision(site.id, {
      areaMask: 1,
      address: { kind: "path", path: "/about" },
      revisionId: open.draft.revisionId,
      texts: { mode: "current", actorUserId: 0, confirmedVersionIds: [], withheldContentIds: [] },
    });
  };

  it("carries a withdrawn text as withdrawn: it stays offline on the target, through a Page publish too", async () => {
    const origin = await createPhiTestSite("transfer-withdrawn-from");
    await assetIn(origin, await folder(origin, "Brand"), "logo");
    const all = await readPhisSiteSnapshot(getPool(), siteOf(source), ["pages"], packages);
    const importOn = async (site: PhiTestSite, file: typeof all, publish: boolean, force = false) => {
      const plan = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(site), file, ["pages"], packages), {
        parts: ["pages"], dryRun: false, publish, force, ignoreModuleFingerprint: false,
      });
      expect(plan.report.blockers).toEqual([]);
      await applyPhisSiteImport(siteOf(site), file, plan, { kind: "operator" });
      return plan;
    };
    await importOn(origin, all, true);
    const [row] = (await getPool().query<{ id: number }>("SELECT id FROM phis.site_content WHERE site_id = $1", [origin.id])).rows;
    await withdrawSiteWidgetContent({ siteId: origin.id, contentId: row!.id });

    const file = readPhisSiteTransferFile(await readPhisSiteSnapshot(getPool(), siteOf(origin), ["pages"], packages));
    const entry = () => Object.values(file.parts.pages!.pages.find((page) => page.path === "/about")!.content)[0];
    expect(entry()).toMatchObject({ published: false, withdrawn: true });

    // Into Drafts: marked, and the Builder's publish of the Page leaves it offline.
    const drafts = await createPhiTestSite("transfer-withdrawn-drafts");
    await assetIn(drafts, await folder(drafts, "Brand"), "logo");
    await importOn(drafts, file, false);
    expect(await contentOf(drafts)).toEqual([{ published: false, withdrawn: true }]);
    await publishAbout(drafts);
    expect(await contentOf(drafts)).toEqual([{ published: false, withdrawn: true }]);

    // Back onto the source, which shows the text again: the file's ids are its own, so the import meets the
    // same content. Publishing takes it off the live Site, and the plan says the Page changes.
    await publishSiteWidgetContents({
      siteId: origin.id,
      items: (await getPool().query<{ contentId: number; versionId: number }>(
        `SELECT id AS "contentId", current_version_id AS "versionId" FROM phis.site_content WHERE site_id = $1`,
        [origin.id],
      )).rows,
    });
    expect(await contentOf(origin)).toEqual([{ published: true, withdrawn: false }]);
    // Into Drafts first: what the target shows stays live and unmarked.
    await importOn(origin, file, false);
    expect(await contentOf(origin)).toEqual([{ published: true, withdrawn: false }]);
    const plan = await importOn(origin, file, true, true);
    expect(plan.report.scopes.find((scope) => scope.scope === "pages:public/about")?.action).toBe("update");
    expect(await contentOf(origin)).toEqual([{ published: false, withdrawn: true }]);
    const again = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(origin), file, ["pages"], packages), {
      parts: ["pages"], dryRun: true, publish: true, force: true, ignoreModuleFingerprint: false,
    });
    expect(again.report.scopes.find((scope) => scope.scope === "pages:public/about")?.action).toBe("unchanged");
  });

  it("lands as Drafts without publish, and refuses to overwrite an open Draft unless forced", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["pages"], packages);
    const plan = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(target), file, ["pages"], packages), {
      parts: ["pages"], dryRun: false, publish: false, force: false, ignoreModuleFingerprint: false,
    });
    await applyPhisSiteImport(siteOf(target), file, plan, { kind: "operator" });
    const draft = await getSiteCurrentPageDraft(target.id, { areaMask: 1, address: { kind: "path", path: "/about" } });
    expect(draft).not.toBeNull();

    const blocked = planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(target), file, ["pages"], packages), {
      parts: ["pages"], dryRun: false, publish: false, force: false, ignoreModuleFingerprint: false,
    });
    expect(blocked.report.openDrafts).toContain("pages:public/about");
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
      parts: ["settings"], dryRun: false, publish: false, force: false, ignoreModuleFingerprint: false,
    });
    await applyPhisSiteImport(siteOf(target), edited, plan, { kind: "operator" });
    const { rows: [row] } = await getPool().query<{ name: string; time_zone: string; hostname: string }>(
      "SELECT name, time_zone, hostname FROM phis.sites WHERE id = $1",
      [target.id],
    );
    expect(row).toEqual({ name: "Imported", time_zone: "Europe/Zurich", hostname: `${target.key}.invalid` });
  });

  const planOn = async (site: PhiTestSite, file: Awaited<ReturnType<typeof readPhisSiteSnapshot>>, parts: PhisSiteTransferPart[], options: { publish?: boolean; force?: boolean; dryRun?: boolean } = {}) =>
    validatePhisSiteImportTrees(file, planPhisSiteImport(file, await readPhisSiteImportTarget(getPool(), siteOf(site), file, parts, packages), {
      parts, dryRun: options.dryRun ?? false, publish: options.publish ?? false, force: options.force ?? false, ignoreModuleFingerprint: false,
    }));
  const applyExpectingFailure = async (site: PhiTestSite, file: Awaited<ReturnType<typeof readPhisSiteSnapshot>>, plan: PhisSiteImportPlan) => {
    const failure = await applyPhisSiteImport(siteOf(site), file, plan, { kind: "operator" }).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(PhisSiteImportError);
    return failure as PhisSiteImportError;
  };
  /** A Site holding a copy of the source's Asset, so the file's references resolve on it. */
  const freshSite = async (name: string) => {
    const site = await createPhiTestSite(name);
    await assetIn(site, await folder(site, "Brand"), "logo");
    return site;
  };
  const pagePaths = async (site: PhiTestSite) => (await getPool().query<{ path: string; published_revision_id: number | null }>(
    "SELECT path, published_revision_id FROM phis.site_page_scopes WHERE site_id = $1 ORDER BY path", [site.id])).rows;

  it("checks every tree with the Builder's validation in the plan, a dry run's too, before anything is written", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["pages"], packages);
    const about = file.parts.pages!.pages.find((entry) => entry.path === "/about")!;
    const broken = {
      ...file,
      parts: { pages: { version: 2 as const, contents: [], pages: [{ ...about, path: "/about-broken", tree: { ...about.tree, layoutNodes: [{ id: 42 }] } }] } },
    };
    // The target holds /contact, which the tree links: every reference resolves, only the tree is wrong.
    const plan = await planOn(target, broken, ["pages"], { dryRun: true });
    expect(plan.report.unresolved).toEqual([]);
    expect(plan.report.invalid).toEqual([expect.objectContaining({ scope: "pages:public/about-broken" })]);
    expect(plan.report.ready).toBe(false);
    expect(plan.report.blockers.at(-1)).toMatch(/fail the Builder's validation/u);
    expect((await pagePaths(target)).map((row) => row.path)).not.toContain("/about-broken");
  });

  it("publishes only once every Draft is written, and stops at a Draft opened after the plan unless forced", async () => {
    const fresh = await freshSite("transfer-late-draft");
    const parts: PhisSiteTransferPart[] = ["theme", "pages"];
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), parts, packages);
    const plan = await planOn(fresh, file, parts, { publish: true });
    expect(plan.report.ready).toBe(true);
    // Somebody opens a Theme Draft between the plan and the import.
    await saveSiteThemeDraftRevision(fresh.id, { key: "default", label: "Mine", theme: { palette: {} } });
    const failure = await applyExpectingFailure(fresh, file, plan);
    expect(failure.conflict).toBe(true);
    expect(failure.failedScope).toBe("theme:default");
    // The Pages before it stayed written, as Drafts: nothing was published.
    expect(failure.applied.map((entry) => [entry.scope, entry.published])).toEqual([
      ["pages:public/about", false],
      ["pages:public/contact", false],
      ["theme:dark", false],
    ]);
    expect((await pagePaths(fresh)).map((row) => row.published_revision_id)).toEqual([null, null]);
    const { rows: [row] } = await getPool().query<{ theme: Record<string, unknown> }>("SELECT theme FROM phis.sites WHERE id = $1", [fresh.id]);
    expect(row!.theme).not.toHaveProperty("brand");

    const forced = await planOn(fresh, file, parts, { publish: true, force: true });
    const result = await applyPhisSiteImport(siteOf(fresh), file, forced, { kind: "operator" });
    expect(result.applied.every((entry) => entry.published)).toBe(true);
    expect((await pagePaths(fresh)).every((page) => page.published_revision_id != null)).toBe(true);
  });

  it("takes back the placeholder of a Page it created when a later scope conflicts", async () => {
    const fresh = await freshSite("transfer-placeholder");
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["pages"], packages);
    const plan = await planOn(fresh, file, ["pages"]);
    // /contact is created on the target meanwhile; /about's empty Draft was made first and must go again.
    await savePage(fresh.id, page("/contact"));
    const failure = await applyExpectingFailure(fresh, file, plan);
    expect(failure.conflict).toBe(true);
    expect(failure.failedScope).toBe("pages:public/contact");
    expect(failure.applied).toEqual([]);
    expect((await pagePaths(fresh)).map((row) => row.path)).toEqual(["/contact"]);
  });

  it("makes only the file's live Theme the Site's, and switches to it when only that changed", async () => {
    const fresh = await freshSite("transfer-live-theme");
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["theme"], packages);
    expect(Object.keys(file.parts.theme!.themes).sort()).toEqual(["dark", "default"]);
    expect(file.parts.theme!.live).toBe("default");
    const shown = async () => (await getPool().query<{ theme: Record<string, unknown> }>(
      "SELECT theme FROM phis.sites WHERE id = $1", [fresh.id])).rows[0]!.theme;

    const dark = { ...file, parts: { theme: { ...file.parts.theme!, live: "dark" } } };
    await applyPhisSiteImport(siteOf(fresh), dark, await planOn(fresh, dark, ["theme"], { publish: true }), { kind: "operator" });
    expect(await shown()).toEqual({ palette: { mode: "dark" } });
    const own = await readPhisSiteSnapshot(getPool(), siteOf(fresh), ["theme"], packages);
    expect(own.parts.theme!.live).toBe("dark");
    expect(Object.keys(own.parts.theme!.themes).sort()).toEqual(["dark", "default"]);

    const plan = await planOn(fresh, file, ["theme"], { publish: true });
    expect(plan.report.scopes).toEqual([
      { part: "theme", scope: "theme:dark", action: "unchanged" },
      { part: "theme", scope: "theme:default", action: "unchanged" },
      { part: "theme", scope: null, action: "update" },
    ]);
    await applyPhisSiteImport(siteOf(fresh), file, plan, { kind: "operator" });
    expect(await shown()).toHaveProperty("brand");
  });

  it("refuses a settings part whose name is more than one line", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["settings"], packages);
    const broken = { ...file, parts: { settings: { ...file.parts.settings!, name: "A\n[Service]" } } };
    const plan = await planOn(target, broken, ["settings"], { dryRun: true });
    expect(plan.report.blockers).toEqual(["settings: A Site's name holds no line breaks or other control characters."]);
    expect(plan.report.ready).toBe(false);
  });

  it("refuses settings and translations in locales the target cannot take", async () => {
    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["settings", "translations"], packages);
    const foreign = {
      ...file,
      parts: {
        settings: { ...file.parts.settings!, availableLocales: [...file.parts.settings!.availableLocales, "xx-yy"] },
        translations: { version: 1 as const, entries: [{ ctx: "", msg: "Hello", translations: { "zz-qq": "Hallo" } }] },
      },
    };
    const plan = await planOn(target, foreign, ["settings", "translations"], { dryRun: true });
    expect(plan.report.blockers).toEqual(expect.arrayContaining([
      expect.stringMatching(/^settings: xx-yy is not among the installation's translation\.supportedLocales/u),
      expect.stringMatching(/^translations: the target does not offer zz-qq/u),
    ]));
  });

  it("refuses to revert an Area half with an open Working Draft, and plans a no-op area set as unchanged", async () => {
    const draft = validateCmsAreaModulesWriteInput({ area: "public", config: { modules: { runtimeModules: [], seed: [], mediaSpaces: {}, threadKinds: [], authUiProviderModuleId: null } } });
    if (!draft.ok) throw new Error(draft.error);
    await saveSiteAreaModulesDraftRevision(source.id, draft.value, { createdByUserId: null });
    const { rows: [scope] } = await getPool().query<{ published_modules_revision_id: number }>(
      "SELECT published_modules_revision_id FROM phis.site_area_scopes WHERE site_id = $1 AND area_id = 1", [source.id]);
    await expect(revertPhisSiteArea(siteOf(source), "public", scope!.published_modules_revision_id, false, { kind: "operator" }))
      .rejects.toThrow(/open Working Draft/u);

    // An app Area structure with one Region, made the Builder's way.
    const preset = { ownerModuleId: "@phis/ui/modules/app", presetKey: "app-area-preset", sourcePresetVersion: 1 };
    const structure = (extra: Record<string, unknown>) => {
      const validated = validateCmsAreaPresetWriteInput({
        area: "app", sourcePreset: preset, preset: { config: {} }, regions: [], overlays: [], layoutNodes: [], contentWidgets: [], controllerSettings: [], ...extra,
      });
      if (!validated.ok) throw new Error(`${validated.error} ${(validated.details ?? []).join(" ")}`);
      return validated.value;
    };
    const first = await saveSiteAreaDraftRevision(source.id, structure({}), { createdByUserId: null });
    const root = createPhiDraftCmsInstanceId({ domain: "area", draftRevisionId: first.revisionId, sequence: 1 });
    const saved = await saveSiteAreaDraftRevision(source.id, structure({
      draft: { revisionId: first.revisionId, version: first.draft.version, nextNodeSequence: 2 },
      regions: [{ regionType: 1, rootLayoutNodeId: root }],
      layoutNodes: [{ id: root, parentLayoutNodeId: null, widgetType: "@phis/ui/modules/core/layouts/flex-vertical", slotIndex: 0, config: { gap: 8 } }],
    }), { createdByUserId: null });
    await publishSiteAreaRevision(source.id, { texts: { mode: "none" }, areaMask: 2, sourcePreset: saved.sourcePreset!, revisionId: saved.revisionId });

    const file = await readPhisSiteSnapshot(getPool(), siteOf(source), ["structure"], packages);
    const tree = file.parts.structure!.areas.app!.tree;
    const plan = async (config: Record<string, unknown>) => (await planOn(source, narrowPhisSiteTransferFile(file, "structure", "app", patchPhisAreaNode(tree, root, config)), ["structure"], { dryRun: true }))
      .report.scopes;
    expect(await plan({ gap: 8 })).toEqual([{ part: "structure", scope: "structure:app", action: "unchanged" }]);
    expect(await plan({ gap: 16 })).toEqual([{ part: "structure", scope: "structure:app", action: "update" }]);
  });

  /*
   * What an Author wrote on a Module's Page and a header nobody ever saved: content rows on preset nodes, with
   * no stored tree anywhere.
   */
  it("carries content on no stored tree: written on a Module Page and on an unsaved header, with its place", async () => {
    const owner = "@phis/pgtest-transfer/modules/x";
    const identity = { domain: "page" as const, ownerModuleId: owner, presetKey: "home" };
    const heading = createPhiPresetCmsInstanceId({ ...identity, nodeKey: "heading" });
    const draftOnly = createPhiPresetCmsInstanceId({ ...identity, nodeKey: "intro" });
    const logo = createPhiPresetCmsInstanceId({ ...identity, domain: "area", nodeKey: "logo" });
    const from = await createPhiTestSite("transfer-standalone-from");
    const image = await assetIn(from, await folder(from, "Brand"), "logo");
    const write = (instanceId: string, storage: "text" | "asset", value: string | number, place: Parameters<typeof saveSiteWidgetContent>[0]["place"]) =>
      saveSiteWidgetContent({
        siteId: from.id, instanceId, storage, value, baseVersionId: null, slug: `cms-widget-${instanceId}`,
        referenceAreaId: 1, place,
      });
    const onPage = { scope: "page" as const, area: "public", path: null, ownerModuleId: owner, presetKey: "home" };
    const written = await write(heading, "text", "Written by an Author", onPage);
    await write(draftOnly, "text", "Not yet published", onPage);
    const picture = await write(logo, "asset", image, { scope: "area", area: "public" });
    await publishSiteWidgetContents({ siteId: from.id, items: [written, picture] });
    await savePage(from.id, page("/stored"));
    await publishSitePageRevision(from.id, { texts: { mode: "none" }, areaMask: 1, address: { kind: "path", path: "/stored" } });

    const parts: PhisSiteTransferPart[] = ["structure", "pages"];
    const file = readPhisSiteTransferFile(await readPhisSiteSnapshot(getPool(), siteOf(from), parts, packages));
    const byId = <T extends { instanceId: string }>(entries: T[]) => new Map(entries.map((entry) => [entry.instanceId, entry]));
    expect(byId(file.parts.pages!.contents)).toEqual(byId([
      {
        instanceId: heading, area: "public", ownerModuleId: owner, presetKey: "home",
        storage: "text", value: "Written by an Author", published: true,
      },
      {
        instanceId: draftOnly, area: "public", ownerModuleId: owner, presetKey: "home",
        storage: "text", value: "Not yet published", published: false,
      },
    ]));
    expect(file.parts.structure!.contents).toEqual([
      { instanceId: logo, area: "public", storage: "asset", value: image, published: true },
    ]);
    expect(file.references.assets[String(image)]).toMatchObject({ name: "logo.png" });
    expect(() => readPhisSiteTransferFile({ ...file, version: 1 })).toThrow(/version is 1; this PhiS reads version 2/u);
    expect(pickPhisSiteTransferScopes(file, ["pages:public/stored"]).parts.pages!.contents).toEqual([]);

    const to = await createPhiTestSite("transfer-standalone-to");
    const copy = await assetIn(to, await folder(to, "Brand"), "logo");
    const stored = async () => (await getPool().query<{ instance_id: string; published: boolean; place: unknown; asset_id: number | null }>(
      `SELECT c.instance_id, c.published_version_id IS NOT NULL AS published, c.meta->'place' AS place, v.asset_id
       FROM phis.site_content c JOIN phis.site_content_versions v ON v.id = c.current_version_id
       WHERE c.site_id = $1`,
      [to.id],
    )).rows;

    const dry = await planOn(to, file, parts, { dryRun: true });
    expect(dry.report.blockers).toEqual([]);
    const pageScope = `pages:public@${owner}#home`;
    expect(dry.report.contents.map(({ instanceId, scope, action }) => [instanceId, scope, action])).toEqual(
      expect.arrayContaining([
        [heading, pageScope, "create"], [draftOnly, pageScope, "create"], [logo, "structure:public", "create"],
      ]),
    );
    expect(await stored()).toEqual([]);
    const lacking = planPhisSiteImport(
      file,
      await readPhisSiteImportTarget(getPool(), siteOf(to), file, parts, buildPhisModulePackages([])),
      { parts, dryRun: true, publish: false, force: false, ignoreModuleFingerprint: true },
    );
    expect(lacking.report.missingModules).toEqual([owner]);

    const drafts = await applyPhisSiteImport(siteOf(to), file, await planOn(to, file, parts, {}), { kind: "operator" });
    expect(drafts.contentsApplied).toHaveLength(3);
    expect(drafts.contentsApplied.every((entry) => !entry.published)).toBe(true);
    const rows = new Map((await stored()).map((row) => [row.instance_id, row]));
    expect([...rows.values()].map((row) => row.published)).toEqual([false, false, false]);
    expect(rows.get(heading)!.place).toEqual({ scope: "page", area: "public", pageScopeId: null, ownerModuleId: owner, presetKey: "home" });
    expect(rows.get(logo)).toMatchObject({ asset_id: copy, place: { scope: "area", area: "public" } });

    const live = await applyPhisSiteImport(siteOf(to), file, await planOn(to, file, parts, { publish: true, force: true }), { kind: "operator" });
    expect(new Map(live.contentsApplied.map((entry) => [entry.instanceId, entry.published])))
      .toEqual(new Map([[heading, true], [logo, true]]));
    expect(new Map((await stored()).map((row) => [row.instance_id, row.published])))
      .toEqual(new Map([[heading, true], [draftOnly, false], [logo, true]]));
    const again = await planOn(to, file, parts, { publish: true, dryRun: true, force: true });
    expect(again.report.contents.map((entry) => entry.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
  });
});
