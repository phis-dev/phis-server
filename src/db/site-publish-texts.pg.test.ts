import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestAsset,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  withPhiTestClient,
  type PhiTestSite,
} from "../../test/pg/harness";
import { PhiCmsStatus } from "@phis/contracts/cms";
import { createPhiDraftCmsInstanceId, createPhiPresetCmsInstanceId } from "@/lib/cms/instance-id";
import {
  validateCmsAreaModulesWriteInput,
  validateCmsAreaPresetWriteInput,
  validateCmsPageWriteInput,
} from "@/lib/cms/write-validation";
import {
  changeSitePagePath,
  deleteSitePageDraftRevision,
  getResolvedSitePageTree,
  getSiteCurrentPageDraft,
  listSitePageScopes,
  getSiteCurrentAreaModulesDraft,
  getSiteCurrentAreaModulesDrafts,
  publishSiteAreaModulesRevision,
  publishSiteAreaRevision,
  publishSitePageRevision,
  saveSiteAreaDraftRevision,
  saveSiteAreaModulesDraftRevision,
  saveSitePageDraftRevision,
} from "./site-pages";
import {
  listSiteCmsReferencesToAsset,
  PhiCmsReferenceSourceKind,
  replaceSiteCmsReferencesWithDb,
} from "./site-cms-references";
import {
  deleteSiteNavigationDraftRevision,
  publishSiteNavigationRevision,
  saveSiteNavigationDraftRevision,
} from "./site-navigation";
import { getSiteCurrentThemeDraft, publishSiteThemeRevision, saveSiteThemeDraftRevision } from "./site-theme";
import { listSiteReleases } from "./site-releases";
import { deleteSiteRevisionHistoryEntry, restoreSiteRevision } from "./site-revisions";
import { readSiteSubmission, submitSiteRevision, withdrawSiteRevisionSubmission } from "./site-submissions";
import { listSiteTexts } from "./site-texts";
import {
  SiteSubmissionChangedError,
  SiteTextsByOthersError,
  SiteTextWithheldError,
  type SitePublishTexts,
} from "./site-tree-texts";
import {
  publishSiteWidgetContents,
  saveSiteWidgetContent,
  submitSiteWidgetContents,
  withdrawSiteWidgetContent,
} from "./site-widget-content";

/** Publishing with texts and submitting a Page (CONTENT.md). */
let sequence = 0;
const draftId = () => createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 31, sequence: ++sequence });

type Widget = { id: string; text?: string; base?: number | null };

function treeInput(widgets: Widget[], root: string, page: { status?: number } = {}) {
  return {
    page: {
      status: page.status ?? PhiCmsStatus.Published,
      flags: 0,
      visibilityMask: 1,
      heroRootLayoutNodeId: null,
      headerBottomRootLayoutNodeId: null,
      siderRightRootLayoutNodeId: null,
      contentRootLayoutNodeId: root,
      footerTopRootLayoutNodeId: null,
      drawerRightRootLayoutNodeId: null,
      layoutConfig: { pageRegionConfigs: {} },
    },
    overlays: [],
    layoutNodes: [{
      id: root,
      parentLayoutNodeId: null,
      widgetType: "@phis/ui/modules/core/layouts/flex-vertical",
      slotIndex: 0,
      status: 1,
      visibilityMask: 1,
      config: {},
    }],
    contentWidgets: widgets.map((widget, index) => ({
      id: widget.id,
      parentLayoutNodeId: root,
      widgetType: "@phis/ui/modules/core/widgets/simple-text",
      slotIndex: index,
      status: 1,
      visibilityMask: 1,
      config: widget.text === undefined ? {} : { text: widget.text },
      contentVersionId: widget.base ?? null,
      contentBinding: { storage: "text" as const, sourceField: "text" },
    })),
    controllerSettings: [],
  };
}

describe("publishing and submitting with texts, against PostgreSQL", () => {
  let site: PhiTestSite;
  let builder: number;
  let author: number;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("publish-texts");
    builder = await createPhiTestUser(site);
    author = await createPhiTestUser(site);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const current = (extra: Partial<Extract<SitePublishTexts, { mode: "current" }>> = {}): SitePublishTexts => ({
    mode: "current",
    actorUserId: builder,
    confirmedVersionIds: [],
    withheldContentIds: [],
    ...extra,
  });

  const newPath = () => `/pgtest-publish-${Math.random().toString(36).slice(2)}`;
  const addressOf = (path: string) => ({ kind: "path" as const, path });

  async function save(path: string, root: string, widgets: Widget[], options: { status?: number } = {}) {
    const validated = validateCmsPageWriteInput({
      area: "public",
      path,
      sourcePreset: null,
      ...treeInput(widgets, root, options),
    });
    if (!validated.ok) throw new Error(`Invalid test page input: ${validated.error}`);
    const draft = await getSiteCurrentPageDraft(site.id, { areaMask: 1, address: addressOf(path) });
    return saveSitePageDraftRevision(
      site.id,
      { ...validated.value, ...(draft ? { draft: draft.draft } : {}) },
      { createdByUserId: builder },
    );
  }

  const publish = (path: string, revisionId: number, texts: SitePublishTexts, pendingPath?: string | null) =>
    publishSitePageRevision(site.id, { areaMask: 1, address: addressOf(path), revisionId, texts, pendingPath });

  async function createPage(values: string[]) {
    const path = newPath();
    const root = draftId();
    const widgets = values.map((text) => ({ id: draftId(), text }));
    const saved = await save(path, root, widgets);
    return { path, root, ids: widgets.map((widget) => widget.id), saved };
  }

  async function row(instanceId: string) {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{
      id: number;
      current: number;
      published: number | null;
      submitted: number | null;
    }>(
      `SELECT id, current_version_id AS current, published_version_id AS published,
              submitted_version_id AS submitted
       FROM phis.site_content WHERE site_id = $1 AND instance_id = $2`,
      [site.id, instanceId],
    );
    return rows[0]!;
  }

  /** A content write as the Editor makes it, on the current version. */
  async function write(instanceId: string, value: string, userId: number) {
    const existing = await row(instanceId);
    await saveSiteWidgetContent({
      siteId: site.id,
      instanceId,
      storage: "text",
      value,
      baseVersionId: existing?.current ?? null,
      slug: `pgtest-${instanceId}`,
      referenceAreaId: 1,
      createdByUserId: userId,
    });
    return row(instanceId);
  }

  async function liveText(path: string, id: string) {
    const tree = await getResolvedSitePageTree(site.id, 1, addressOf(path));
    return tree?.contentWidgets.find((widget) => widget.id === id)?.resolvedContent?.textFields.text?.source ?? null;
  }

  async function publishedRevisionId(path: string) {
    const scope = (await listSitePageScopes(site.id, 1)).find((entry) => entry.path === path);
    return scope?.publishedRevisionId ?? null;
  }

  async function revisionTree(revisionId: number) {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ tree: string }>(
      `SELECT tree_json::text AS tree FROM phis.site_page_revisions WHERE id = $1`,
      [revisionId],
    );
    return rows[0]?.tree ?? null;
  }

  async function marker() {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ marker: string }>(
      `SELECT marker::text FROM phis.site_read_marker WHERE site_id = $1`,
      [site.id],
    );
    return rows[0]?.marker ?? null;
  }

  it("puts structure and texts live together", async () => {
    const page = await createPage(["One", "Two"]);
    const result = await publish(page.path, page.saved.revisionId, current());
    expect(result.contents.map((text) => text.instanceId).sort()).toEqual([...page.ids].sort());
    expect(await liveText(page.path, page.ids[0]!)).toBe("One");
    expect(await liveText(page.path, page.ids[1]!)).toBe("Two");
  });

  it("leaves structure and texts as they were when the publish fails after the texts were decided", async () => {
    const page = await createPage(["Before"]);
    await publish(page.path, page.saved.revisionId, current());
    const next = await save(page.path, page.root, [{ id: page.ids[0]!, text: "After", base: (await row(page.ids[0]!)).current }]);
    const pool = await requirePhiTestDatabase();
    // The content update is the last statement; this makes it fail.
    await pool.query(
      `CREATE OR REPLACE FUNCTION phis.pgtest_refuse_publish() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION 'pgtest refuses this publish'; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER pgtest_refuse_publish BEFORE UPDATE OF published_version_id ON phis.site_content
       FOR EACH ROW WHEN (NEW.site_id = ${site.id}) EXECUTE FUNCTION phis.pgtest_refuse_publish()`,
    );
    try {
      await expect(publish(page.path, next.revisionId, current())).rejects.toThrow("pgtest refuses this publish");
    } finally {
      await pool.query(`DROP TRIGGER pgtest_refuse_publish ON phis.site_content`);
      await pool.query(`DROP FUNCTION phis.pgtest_refuse_publish()`);
    }
    expect(await publishedRevisionId(page.path)).toBe(page.saved.revisionId);
    expect(await liveText(page.path, page.ids[0]!)).toBe("Before");
    expect((await getSiteCurrentPageDraft(site.id, { areaMask: 1, address: addressOf(page.path) }))?.revisionId)
      .toBe(next.revisionId);
  });

  it("asks about a published text somebody else changed, and takes the confirmation by version", async () => {
    const page = await createPage(["Mine"]);
    await publish(page.path, page.saved.revisionId, current());
    const theirs = await write(page.ids[0]!, "Theirs", author);
    const revisionId = (await publishedRevisionId(page.path))!;

    const refused = await publish(page.path, revisionId, current()).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SiteTextsByOthersError);
    expect((refused as SiteTextsByOthersError).texts).toEqual([expect.objectContaining({
      contentId: theirs.id,
      instanceId: page.ids[0],
      versionId: theirs.current,
      storage: "text",
      preview: "Theirs",
      writtenBy: expect.objectContaining({ userId: author }),
    })]);
    expect(await liveText(page.path, page.ids[0]!)).toBe("Mine");

    // A save between the question and the confirmation is asked about again.
    const newer = await write(page.ids[0]!, "Theirs again", author);
    const again = await publish(page.path, revisionId, current({ confirmedVersionIds: [theirs.current] }))
      .catch((error: unknown) => error);
    expect((again as SiteTextsByOthersError).texts.map((text) => text.versionId)).toEqual([newer.current]);

    await publish(page.path, revisionId, current({ confirmedVersionIds: [newer.current] }));
    expect(await liveText(page.path, page.ids[0]!)).toBe("Theirs again");
  });

  it("publishes without a withheld text, which stays submitted, and always takes a new one", async () => {
    const page = await createPage(["Kept", "Own"]);
    await publish(page.path, page.saved.revisionId, current());
    const kept = page.ids[0]!;
    const own = page.ids[1]!;
    const theirs = await write(kept, "Changed by the Author", author);
    await submitSiteWidgetContents({ siteId: site.id, items: [{ contentId: theirs.id, versionId: theirs.current }] });
    const mine = await write(own, "Changed by the Builder", builder);
    const fresh = draftId();
    const next = await save(page.path, page.root, [
      { id: kept }, { id: own }, { id: fresh, text: "Placeholder" },
    ]);
    await write(fresh, "New, written by the Author", author);

    await expect(publish(page.path, next.revisionId, current({ withheldContentIds: [(await row(fresh)).id] })))
      .rejects.toBeInstanceOf(SiteTextWithheldError);
    await expect(publish(page.path, next.revisionId, current({ withheldContentIds: [mine.id] })))
      .rejects.toBeInstanceOf(SiteTextWithheldError);
    await publish(page.path, next.revisionId, current({ withheldContentIds: [theirs.id] }));

    expect(await liveText(page.path, kept)).toBe("Kept");
    expect(await liveText(page.path, own)).toBe("Changed by the Builder");
    expect(await liveText(page.path, fresh)).toBe("New, written by the Author");
    expect(await row(kept)).toMatchObject({ current: theirs.current, submitted: theirs.current });
  });

  it("does not publish the text of a removed Widget and clears its submission", async () => {
    const page = await createPage(["Stays", "Goes"]);
    await publish(page.path, page.saved.revisionId, current());
    const gone = await write(page.ids[1]!, "Never live", builder);
    await submitSiteWidgetContents({ siteId: site.id, items: [{ contentId: gone.id, versionId: gone.current }] });
    const next = await save(page.path, page.root, [{ id: page.ids[0]! }]);
    const result = await publish(page.path, next.revisionId, current());
    expect(result.contents).toEqual([]);
    expect(await row(page.ids[1]!)).toMatchObject({ published: gone.published, submitted: null });
  });

  it("publishes no text with a deletion", async () => {
    const page = await createPage(["Old"]);
    await publish(page.path, page.saved.revisionId, current());
    const changed = await write(page.ids[0]!, "Unpublished change", builder);
    const next = await save(page.path, page.root, [{ id: page.ids[0]! }], { status: PhiCmsStatus.Deleted });
    const result = await publish(page.path, next.revisionId, current());
    expect(result.contents).toEqual([]);
    expect(await row(page.ids[0]!)).toMatchObject({ published: changed.published, current: changed.current });
  });

  it("publishes a preset node's text where it has a row, and nothing for one without", async () => {
    const preset = { ownerModuleId: "@phis/pgtest/texts", presetKey: `p-${Math.random()}`, sourcePresetVersion: 1 };
    const node = (nodeKey: string) => createPhiPresetCmsInstanceId({
      domain: "page", ownerModuleId: preset.ownerModuleId, presetKey: preset.presetKey, nodeKey,
    });
    const [root, edited, shipped] = [node("layout/root"), node("widget/edited"), node("widget/shipped")];
    const address = { kind: "preset" as const, ownerModuleId: preset.ownerModuleId, presetKey: preset.presetKey };
    const validated = validateCmsPageWriteInput({
      area: "public", path: "/", sourcePreset: preset,
      ...treeInput([{ id: edited, text: "Shipped A" }, { id: shipped, text: "Shipped B" }], root),
    });
    if (!validated.ok) throw new Error(validated.error);
    const saved = await saveSitePageDraftRevision(site.id, validated.value, { createdByUserId: builder });
    await write(edited, "Written", builder);

    const result = await publishSitePageRevision(site.id, {
      areaMask: 1, address, revisionId: saved.revisionId, texts: current(),
    });
    expect(result.contents.map((text) => text.instanceId)).toEqual([edited]);
    expect(await row(shipped)).toBeUndefined();
  });

  it("publishes an Area shell with its texts", async () => {
    const preset = { ownerModuleId: "@phis/pgtest/shell", presetKey: "shell", sourcePresetVersion: 1 };
    const areaId = () => createPhiDraftCmsInstanceId({ domain: "area", draftRevisionId: 31, sequence: ++sequence });
    const root = areaId();
    const text = areaId();
    const { page: _page, ...tree } = treeInput([{ id: text, text: "Footer words" }], root);
    void _page;
    const validated = validateCmsAreaPresetWriteInput({
      area: "app",
      sourcePreset: preset,
      preset: { config: {} },
      regions: [],
      ...tree,
    });
    if (!validated.ok) throw new Error(`${validated.error} ${validated.details?.join(" ")}`);
    const saved = await saveSiteAreaDraftRevision(site.id, validated.value, { createdByUserId: builder });
    const result = await publishSiteAreaRevision(site.id, {
      areaMask: 2, sourcePreset: preset, revisionId: saved.revisionId, texts: current(),
    });
    expect(result.contents.map((entry) => entry.instanceId)).toEqual([text]);
    expect((await row(text)).published).toBe((await row(text)).current);
  });

  it("keeps the submitted tree as it was when the Builder saves on, and releases it with the Draft ahead", async () => {
    const page = await createPage(["Submitted words"]);
    const id = page.ids[0]!;
    const before = await marker();
    const submitted = await submitSiteRevision(site.id, {
      kind: "page", areaMask: 1, address: addressOf(page.path), revisionId: page.saved.revisionId, userId: builder,
    });
    expect(await marker()).toBe(before);
    const version = (await row(id)).current;
    expect(submitted.contents).toEqual([{ contentId: (await row(id)).id, instanceId: id, versionId: version }]);
    const tree = await revisionTree(page.saved.revisionId);

    const next = await save(page.path, page.root, [{ id, text: "Written after", base: version }]);
    expect(next.revisionId).not.toBe(page.saved.revisionId);
    expect(await revisionTree(page.saved.revisionId)).toBe(tree);
    await expect(deleteSiteRevisionHistoryEntry(site.id, {
      kind: "page", areaMask: 1, address: addressOf(page.path), revisionId: page.saved.revisionId,
    })).rejects.toThrow("cannot be deleted");

    const listed = (await listSiteReleases(site.id))
      .find((item) => item.kind === "page" && item.path === page.path);
    expect(listed).toMatchObject({
      revisionId: page.saved.revisionId,
      change: "new",
      draftAhead: true,
      submittedBy: expect.objectContaining({ userId: builder }),
      emptyTexts: 0,
      texts: [expect.objectContaining({ versionId: version, submitted: true, preview: "Submitted words" })],
    });
    expect((await listSiteReleases(site.id)).filter((item) => item.kind === "content" && item.instanceId === id))
      .toEqual([]);

    await expect(publish(page.path, page.saved.revisionId, { mode: "submitted", confirmedVersionIds: [] }, null))
      .rejects.toBeInstanceOf(SiteSubmissionChangedError);
    await publish(page.path, page.saved.revisionId, { mode: "submitted", confirmedVersionIds: [version] }, null);
    expect(await liveText(page.path, id)).toBe("Submitted words");
    expect((await getSiteCurrentPageDraft(site.id, { areaMask: 1, address: addressOf(page.path) }))?.revisionId)
      .toBe(next.revisionId);
    expect(await readSiteSubmission(site.id, { kind: "page", areaMask: 1, address: addressOf(page.path) }))
      .toBeNull();
  });

  it("drops the submission of a text whose Widget the Builder removed before publishing", async () => {
    const page = await createPage(["Stays", "Submitted, then removed"]);
    const target = { kind: "page" as const, areaMask: 1, address: addressOf(page.path) };
    await submitSiteRevision(site.id, { ...target, revisionId: page.saved.revisionId, userId: builder });
    const next = await save(page.path, page.root, [{ id: page.ids[0]! }]);
    await publish(page.path, next.revisionId, current());
    expect(await row(page.ids[1]!)).toMatchObject({ published: null, submitted: null });
    expect(await readSiteSubmission(site.id, target)).toBeNull();
  });

  it("withdraws with the texts, and discard and restore treat a submission as told", async () => {
    const page = await createPage(["Draft words"]);
    const address = addressOf(page.path);
    const target = { kind: "page" as const, areaMask: 1, address };
    await submitSiteRevision(site.id, { ...target, revisionId: page.saved.revisionId, userId: builder });
    await expect(withdrawSiteRevisionSubmission(site.id, { ...target, revisionId: page.saved.revisionId + 999999 }))
      .rejects.toBeInstanceOf(SiteSubmissionChangedError);
    expect(await withdrawSiteRevisionSubmission(site.id, { ...target, revisionId: page.saved.revisionId }))
      .toEqual({ withdrawn: true });
    expect((await row(page.ids[0]!)).submitted).toBeNull();

    await submitSiteRevision(site.id, { ...target, revisionId: page.saved.revisionId, userId: builder });
    await restoreSiteRevision(site.id, { ...target, revisionId: page.saved.revisionId });
    expect((await readSiteSubmission(site.id, target))?.revisionId).toBe(page.saved.revisionId);
    await deleteSitePageDraftRevision(site.id, { areaMask: 1, address });
    expect(await readSiteSubmission(site.id, target)).toBeNull();
    expect((await row(page.ids[0]!)).submitted).toBeNull();
  });

  it("refuses the release when the text or the pending path changed", async () => {
    const page = await createPage(["Listed"]);
    await publish(page.path, page.saved.revisionId, current());
    const target = { kind: "page" as const, areaMask: 1, address: addressOf(page.path) };
    const changed = await write(page.ids[0]!, "Submitted change", builder);
    const next = await save(page.path, page.root, [{ id: page.ids[0]! }]);
    await submitSiteRevision(site.id, { ...target, revisionId: next.revisionId, userId: builder });
    const listed: SitePublishTexts = { mode: "submitted", confirmedVersionIds: [changed.current] };

    const newer = await write(page.ids[0]!, "Submitted again", author);
    await submitSiteWidgetContents({ siteId: site.id, items: [{ contentId: newer.id, versionId: newer.current }] });
    await expect(publish(page.path, next.revisionId, listed, null)).rejects.toBeInstanceOf(SiteSubmissionChangedError);

    const scope = (await listSitePageScopes(site.id, 1)).find((entry) => entry.path === page.path)!;
    await changeSitePagePath(site.id, 1, scope.id, `${page.path}-moved`);
    await expect(publish(page.path, next.revisionId, { mode: "submitted", confirmedVersionIds: [newer.current] }, null))
      .rejects.toBeInstanceOf(SiteSubmissionChangedError);
  });

  it("holds what a submitted revision names after the Draft moved on", async () => {
    const page = await createPage(["Linked"]);
    const target = { kind: "page" as const, areaMask: 1, address: addressOf(page.path) };
    const asset = await createPhiTestAsset(site, `pgtest/submitted-${Math.random()}`);
    const scope = (await listSitePageScopes(site.id, 1)).find((entry) => entry.path === page.path)!;
    await withPhiTestClient((client) => replaceSiteCmsReferencesWithDb(client, {
      siteId: site.id,
      sourceKind: PhiCmsReferenceSourceKind.Page,
      sourceScopeId: scope.id,
      sourceRevisionId: page.saved.revisionId,
      references: [{ location: "/pgtest", reference: { kind: "asset", assetId: asset } }],
    }));
    await submitSiteRevision(site.id, { ...target, revisionId: page.saved.revisionId, userId: builder });
    await save(page.path, page.root, [{ id: page.ids[0]! }]);

    expect(await listSiteCmsReferencesToAsset(site.id, asset)).toHaveLength(1);
    await withdrawSiteRevisionSubmission(site.id, { ...target, revisionId: page.saved.revisionId });
    expect(await listSiteCmsReferencesToAsset(site.id, asset)).toHaveLength(0);
  });

  it("submits and releases a Navigation and a Theme the same way, the Draft ahead kept", async () => {
    const saveTheme = async (preset: string, baseRevisionId: number | null) =>
      saveSiteThemeDraftRevision(site.id, { key: "pgtest", theme: { preset }, baseRevisionId });
    const first = await saveTheme("one", null);
    await submitSiteRevision(site.id, { kind: "theme", key: "pgtest", revisionId: first.revisionId, userId: builder });
    const second = await saveTheme("two", first.revisionId);
    expect((await listSiteReleases(site.id)).find((item) => item.kind === "theme"))
      .toMatchObject({ key: "pgtest", revisionId: first.revisionId, draftAhead: true });
    await publishSiteThemeRevision(site.id, { key: "pgtest", revisionId: first.revisionId, makeLive: false });
    expect((await getSiteCurrentThemeDraft(site.id, { key: "pgtest" }))?.revisionId).toBe(second.revisionId);
    expect(await readSiteSubmission(site.id, { kind: "theme", key: "pgtest" })).toBeNull();

    const navigation = await saveSiteNavigationDraftRevision(site.id, {
      key: "public:header",
      overlay: { navKey: "public:header", customItems: [], itemOverrides: [], tombstones: [] },
      nextNodeSequence: 1,
      baseRevisionId: null,
    });
    await submitSiteRevision(site.id, {
      kind: "navigation", key: "public:header", revisionId: navigation.revisionId, userId: builder,
    });
    expect((await listSiteReleases(site.id)).find((item) => item.kind === "navigation"))
      .toMatchObject({ key: "public:header", area: "public", draftAhead: false });
    await deleteSiteNavigationDraftRevision(site.id, { key: "public:header" });
    expect((await listSiteReleases(site.id)).some((item) => item.kind === "navigation")).toBe(false);
  });

  it("forks an Area's Module selection on a save after its submission, and releases the submitted one", async () => {
    const modules = async (runtimeModules: string[]) => {
      const open = await getSiteCurrentAreaModulesDraft(site.id, { areaMask: 1 });
      const validated = validateCmsAreaModulesWriteInput({
        area: "public",
        config: { modules: { runtimeModules } },
        ...(open ? { draft: open.draft } : {}),
      });
      if (!validated.ok) throw new Error(`${validated.error} ${validated.details?.join(" ")}`);
      return saveSiteAreaModulesDraftRevision(site.id, validated.value);
    };
    const first = await modules([]);
    await submitSiteRevision(site.id, { kind: "modules", areaMask: 1, revisionId: first.revisionId, userId: builder });
    const second = await modules(["@pgtest/module"]);
    expect(second.revisionId).not.toBe(first.revisionId);
    expect((await listSiteReleases(site.id)).find((item) => item.kind === "area" && item.part === "modules"))
      .toMatchObject({ revisionId: first.revisionId, draftAhead: true, texts: [] });

    await publishSiteAreaModulesRevision(site.id, { areaMask: 1, revisionId: first.revisionId });
    expect((await getSiteCurrentAreaModulesDraft(site.id, { areaMask: 1 }))?.revisionId).toBe(second.revisionId);
  });

  it("releases a Module selection, Navigation and Theme only while the named revision is still submitted", async () => {
    let selection = 0;
    const kinds = [
      {
        target: { kind: "modules" as const, areaMask: 1 },
        save: async () => {
          const open = await getSiteCurrentAreaModulesDraft(site.id, { areaMask: 1 });
          const validated = validateCmsAreaModulesWriteInput({
            area: "public",
            config: { modules: { runtimeModules: [`@pgtest/release-${++selection}`] } },
            ...(open ? { draft: open.draft } : {}),
          });
          if (!validated.ok) throw new Error(validated.error);
          return saveSiteAreaModulesDraftRevision(site.id, validated.value);
        },
        release: (revisionId: number) =>
          publishSiteAreaModulesRevision(site.id, { areaMask: 1, revisionId, submitted: true }),
      },
      {
        target: { kind: "theme" as const, key: "release" },
        save: async (base: number | null) =>
          saveSiteThemeDraftRevision(site.id, {
            key: "release", theme: { preset: `p${++selection}` }, baseRevisionId: base,
          }),
        release: (revisionId: number) =>
          publishSiteThemeRevision(site.id, { key: "release", revisionId, submitted: true, makeLive: false }),
      },
      {
        target: { kind: "navigation" as const, key: "public:release" },
        save: async (base: number | null) =>
          saveSiteNavigationDraftRevision(site.id, {
            key: "public:release",
            overlay: { navKey: "public:release", customItems: [], itemOverrides: [], tombstones: [] },
            nextNodeSequence: ++selection,
            baseRevisionId: base,
          }),
        release: (revisionId: number) =>
          publishSiteNavigationRevision(site.id, { key: "public:release", revisionId, submitted: true }),
      },
    ];

    for (const { target, save: saveDraft, release } of kinds) {
      const submit = (revisionId: number) => submitSiteRevision(site.id, { ...target, revisionId, userId: builder });
      const first = await saveDraft(null);
      await submit(first.revisionId);
      await withdrawSiteRevisionSubmission(site.id, { ...target, revisionId: first.revisionId });
      // Still the open Working Draft, which the Builder may publish and a release may not.
      await expect(release(first.revisionId)).rejects.toBeInstanceOf(SiteSubmissionChangedError);

      await submit(first.revisionId);
      const second = await saveDraft(first.revisionId);
      await submit(second.revisionId);
      await expect(release(first.revisionId)).rejects.toBeInstanceOf(SiteSubmissionChangedError);

      expect(await release(second.revisionId)).toMatchObject({ revisionId: second.revisionId });
      expect(await readSiteSubmission(site.id, target)).toBeNull();
    }

    // A discard on a scope never published removes the scope; the release says the same.
    await expect(publishSiteNavigationRevision(site.id, { key: "public:gone", revisionId: 1, submitted: true }))
      .rejects.toBeInstanceOf(SiteSubmissionChangedError);
  });

  it("reads the Module drafts of several Areas as one by one", async () => {
    const single = await getSiteCurrentAreaModulesDraft(site.id, { areaMask: 1 });
    const several = await getSiteCurrentAreaModulesDrafts(site.id, [1, 2]);
    expect(several.get(1) ?? null).toEqual(single);
    expect(several.get(2) ?? null).toEqual(await getSiteCurrentAreaModulesDraft(site.id, { areaMask: 2 }));
  });

  it("marks a withdrawn text and no longer counts it as a draft", async () => {
    const page = await createPage(["Withdrawn pin"]);
    await publish(page.path, page.saved.revisionId, current());
    const taken = await row(page.ids[0]!);
    await withdrawSiteWidgetContent({ siteId: site.id, contentId: taken.id });
    const list = async (state: "draft" | "withdrawn" | "submitted" | null) => (await listSiteTexts({
      siteId: site.id, state, area: null, search: "Withdrawn pin", page: 1, pageSize: 10,
      sortKey: "state", sortOrder: "ascend",
    })).rows;

    expect(await list(null)).toMatchObject([{ state: "withdrawn", withdrawn: true }]);
    expect(await list("withdrawn")).toHaveLength(1);
    expect(await list("draft")).toHaveLength(0);
    await submitSiteWidgetContents({ siteId: site.id, items: [{ contentId: taken.id, versionId: taken.current }] });
    expect(await list("submitted")).toMatchObject([{ state: "submitted", withdrawn: true }]);
  });

  it("answers the Texts list with where each text is shown", async () => {
    const page = await createPage(["Findable needle"]);
    await publish(page.path, page.saved.revisionId, current());
    const list = (state: "published" | "draft" | null) => listSiteTexts({
      siteId: site.id, state, area: "public", search: "needle", page: 1, pageSize: 10,
      sortKey: "writtenBy", sortOrder: "ascend",
    });
    expect(await list(null)).toMatchObject({
      total: 1,
      rows: [{ value: "Findable needle", state: "published", place: { scope: "page", path: page.path } }],
    });
    expect((await list("draft")).total).toBe(0);
    const row1 = await write(page.ids[0]!, "Findable needle, changed", author);
    await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: row1.id, versionId: row1.current }] });
    expect((await list("published")).total).toBe(1);
  });

  it("leaves a withdrawn text offline on a Page publish and a release, until the text itself is published", async () => {
    const page = await createPage(["Taken off", "Stays"]);
    await publish(page.path, page.saved.revisionId, current());
    const off = page.ids[0]!;
    const stays = page.ids[1]!;
    const taken = await row(off);
    await withdrawSiteWidgetContent({ siteId: site.id, contentId: taken.id });
    const named = { contentId: taken.id, instanceId: off, versionId: taken.current };

    // An unrelated change.
    const next = await save(page.path, page.root, [{ id: off }, { id: stays, text: "Changed", base: (await row(stays)).current }]);
    const published = await publish(page.path, next.revisionId, current());
    expect(published.withdrawnContents).toEqual([named]);
    expect(published.contents.map((text) => text.instanceId)).toEqual([stays]);
    expect(await liveText(page.path, off)).toBeNull();

    const draft = await save(page.path, page.root, [{ id: off }, { id: stays }]);
    const target = { kind: "page" as const, areaMask: 1, address: addressOf(page.path) };
    await submitSiteRevision(site.id, { ...target, revisionId: draft.revisionId, userId: builder });
    const releases = await listSiteReleases(site.id);
    expect(releases.find((item) => item.kind === "page" && item.path === page.path))
      .toMatchObject({ texts: [], emptyTexts: 0 });
    expect(releases.filter((item) => item.kind === "content" && item.instanceId === off)).toHaveLength(1);
    const released = await publish(page.path, draft.revisionId, { mode: "submitted", confirmedVersionIds: [] }, null);
    expect(released.withdrawnContents).toEqual([named]);
    expect(await row(off)).toMatchObject({ published: null, submitted: taken.current });
    expect(await liveText(page.path, off)).toBeNull();

    await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: taken.id, versionId: taken.current }] });
    expect(await liveText(page.path, off)).toBe("Taken off");
    const changed = await write(off, "Back and changed", builder);
    const again = await publish(page.path, draft.revisionId, current());
    expect(again.withdrawnContents).toEqual([]);
    expect(again.contents.map((text) => text.versionId)).toEqual([changed.current]);
  });

  it("keeps a submitted text visible while the deletion of its Page is submitted", async () => {
    const page = await createPage(["Live"]);
    await publish(page.path, page.saved.revisionId, current());
    const id = page.ids[0]!;
    const theirs = await write(id, "From the Author", author);
    await submitSiteWidgetContents({ siteId: site.id, items: [{ contentId: theirs.id, versionId: theirs.current }] });
    const gone = await save(page.path, page.root, [{ id }], { status: PhiCmsStatus.Deleted });
    await submitSiteRevision(site.id, {
      kind: "page", areaMask: 1, address: addressOf(page.path), revisionId: gone.revisionId, userId: builder,
    });
    const releases = await listSiteReleases(site.id);
    expect(releases.find((item) => item.kind === "page" && item.path === page.path))
      .toMatchObject({ change: "delete", texts: [] });
    expect(releases.filter((item) => item.kind === "content" && item.instanceId === id)).toHaveLength(1);
  });

  it("renames a Page without publishing its texts or writing its tree again", async () => {
    const page = await createPage(["Live words"]);
    await publish(page.path, page.saved.revisionId, current());
    const id = page.ids[0]!;
    const theirs = await write(id, "Not yet live", author);
    const scope = (await listSitePageScopes(site.id, 1)).find((entry) => entry.path === page.path)!;
    await changeSitePagePath(site.id, 1, scope.id, `${page.path}-renamed`);
    // A tree that no longer passes today's validation can still be renamed.
    const pool = await requirePhiTestDatabase();
    await pool.query(
      `UPDATE phis.site_page_revisions
       SET tree_json = jsonb_set(tree_json, '{contentWidgets,0,parentLayoutNodeId}', '"pgtest-nowhere"')
       WHERE id = $1`,
      [page.saved.revisionId],
    );
    const tree = await revisionTree(page.saved.revisionId);

    const result = await publish(page.path, page.saved.revisionId, current());
    expect(result).toMatchObject({
      contents: [],
      withdrawnContents: [],
      moved: { movedFrom: page.path, movedTo: `${page.path}-renamed` },
    });
    expect(await revisionTree(page.saved.revisionId)).toBe(tree);
    expect((await row(id)).published).not.toBe(theirs.current);
  });

  it("locks the texts of a structure save by ascending id, whatever order its nodes are in", async () => {
    const page = await createPage(["Low", "High"]);
    const [low, high] = [await row(page.ids[0]!), await row(page.ids[1]!)].sort((a, b) => a.id - b.id);
    const ordered = low!.id === (await row(page.ids[0]!)).id ? [page.ids[1]!, page.ids[0]!] : page.ids;
    const widgets = await Promise.all(ordered.map(async (id) => ({ id, text: `Changed ${id}`, base: (await row(id)).current })));

    let saving: Promise<unknown> | null = null;
    await withPhiTestClient(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(`SELECT 1 FROM phis.site_content WHERE id = $1 FOR UPDATE`, [low!.id]);
        saving = save(page.path, page.root, widgets);
        await expect.poll(async () => (await client.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        )).rowCount).toBeGreaterThan(0);
        // The waiting save holds nothing above the row it waits for.
        await client.query(`SELECT 1 FROM phis.site_content WHERE id = $1 FOR UPDATE NOWAIT`, [high!.id]);
      } finally {
        await client.query("ROLLBACK");
      }
    });
    await saving;
  });
});
