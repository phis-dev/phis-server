import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  closePhiTestPool,
  createPhiTestAsset,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  withPhiTestClient,
  type PhiTestSite,
} from "../../test/pg/harness";
import { PhiCmsRegionType, PhiCmsStatus } from "@phis/contracts/cms";
import { createPhiDraftCmsInstanceId, createPhiPresetCmsInstanceId } from "@/lib/cms/instance-id";
import { validateCmsAreaPresetWriteInput, validateCmsPageWriteInput } from "@/lib/cms/write-validation";
import {
  deleteSitePageOverride,
  getResolvedSitePageTree,
  getSiteAreaLiveRead,
  getSiteCurrentAreaDraft,
  publishSiteAreaRevision,
  saveSiteAreaDraftRevision,
  getSiteCurrentPageDraft,
  getSitePageRevisionReview,
  publishSitePageRevision,
  saveSitePageDraftRevision,
} from "./site-pages";
import { readSiteTransferContentWithDb } from "./site-transfer";
import { SiteTextWithheldError } from "./site-tree-texts";
import { restoreSiteRevision } from "./site-revisions";
import {
  deleteOrphanedSiteWidgetContentWithDb,
  publishSiteWidgetContents,
  saveSiteWidgetContent,
  SiteContentConflictError,
  submitSiteWidgetContents,
  withdrawSiteWidgetContent,
  writeSiteWidgetContentWithClient,
} from "./site-widget-content";

/**
 * Content publishes apart from structure (CONTENT.md).
 *
 * A Widget's text is bound to its instance and lives in `site_content`; the revision tree keeps neither
 * the text nor a pin. Publishing the Page puts structure live, publishing the content puts the words live,
 * and a placeholder the Builder typed is never live until somebody publishes it.
 */
let sequence = 0;
const draftId = () => createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 7, sequence: ++sequence });

function pageInput(
  path: string,
  ids: { root: string; text: string },
  text: string | undefined,
  base: number | null,
  sourcePreset: { ownerModuleId: string; presetKey: string; sourcePresetVersion: number } | null = null,
  extraWidgets: { id: string; text: string; base?: number }[] = [],
) {
  const validated = validateCmsPageWriteInput({
    area: "public",
    path,
    sourcePreset,
    page: {
      status: PhiCmsStatus.Published,
      flags: 0,
      visibilityMask: 1,
      heroRootLayoutNodeId: null,
      headerBottomRootLayoutNodeId: null,
      siderRightRootLayoutNodeId: null,
      contentRootLayoutNodeId: ids.root,
      footerTopRootLayoutNodeId: null,
      drawerRightRootLayoutNodeId: null,
      layoutConfig: { pageRegionConfigs: {} },
    },
    overlays: [],
    layoutNodes: [{
      id: ids.root,
      parentLayoutNodeId: null,
      widgetType: "@phis/ui/modules/core/layouts/flex-vertical",
      slotIndex: 0,
      status: 1,
      visibilityMask: 1,
      config: {},
    }],
    contentWidgets: [{
      id: ids.text,
      parentLayoutNodeId: ids.root,
      widgetType: "@phis/ui/modules/core/widgets/simple-text",
      slotIndex: 0,
      status: 1,
      visibilityMask: 1,
      config: text === undefined ? {} : { text },
      contentVersionId: base,
      contentBinding: { storage: "text", sourceField: "text" },
    }, ...extraWidgets.map((widget, index) => ({
      id: widget.id,
      parentLayoutNodeId: ids.root,
      widgetType: "@phis/ui/modules/core/widgets/simple-text",
      slotIndex: index + 1,
      status: 1,
      visibilityMask: 1,
      config: { text: widget.text },
      contentVersionId: widget.base ?? null,
      contentBinding: { storage: "text" as const, sourceField: "text" },
    }))],
    controllerSettings: [],
  });
  if (!validated.ok) throw new Error(`Invalid test page input: ${validated.error}`);
  return validated.value;
}

describe("Widget content published apart from structure, against PostgreSQL", () => {
  let site: PhiTestSite;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("widget-content");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  async function createPage(text: string) {
    const path = `/pgtest-content-${Math.random().toString(36).slice(2)}`;
    const ids = { root: draftId(), text: draftId() };
    const created = await saveSitePageDraftRevision(site.id, pageInput(path, ids, text, null), { createOnly: true });
    await publishSitePageRevision(site.id, { texts: { mode: "none" }, areaMask: 1, address: { kind: "path", path }, revisionId: created.revisionId });
    return { path, ids };
  }

  async function liveWidget(path: string, id: string) {
    const tree = await getResolvedSitePageTree(site.id, 1, { kind: "path", path });
    const widget = tree?.contentWidgets.find((entry) => entry.id === id);
    if (!widget) throw new Error(`No live widget ${id} on ${path}.`);
    return widget;
  }

  /** The Page as an editor reads it: the Working Draft where there is one, the published revision otherwise. */
  async function draftWidget(path: string, id: string) {
    const address = { kind: "path" as const, path };
    const draft = await getSiteCurrentPageDraft(site.id, { areaMask: 1, address });
    const tree = draft?.tree ?? (await getSitePageRevisionReview(site.id, await publishedRevisionId(path), {
      areaMask: 1,
      address,
    }))?.tree;
    const widget = tree?.contentWidgets.find((entry) => entry.id === id);
    if (!widget) throw new Error(`No draft widget ${id} on ${path}.`);
    return widget;
  }

  async function publishedRevisionId(path: string) {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ published_revision_id: number }>(
      `SELECT published_revision_id FROM phis.site_page_scopes WHERE site_id = $1 AND path = $2`,
      [site.id, path],
    );
    return rows[0]!.published_revision_id;
  }

  /** A structure save on top of whatever Working Draft the Page has, as the Builder makes it. */
  async function save(path: string, ids: { root: string; text: string }, text: string | undefined, base: number | null) {
    const current = await getSiteCurrentPageDraft(site.id, { areaMask: 1, address: { kind: "path", path } });
    return saveSitePageDraftRevision(site.id, {
      ...pageInput(path, ids, text, base),
      ...(current ? { draft: current.draft } : {}),
    });
  }

  async function contentRow(instanceId: string) {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{
      id: number;
      current_version_id: number | null;
      published_version_id: number | null;
      submitted_version_id: number | null;
      versions: number;
    }>(
      `SELECT c.id, c.current_version_id, c.published_version_id, c.submitted_version_id,
              (SELECT COUNT(*)::int FROM phis.site_content_versions v WHERE v.content_id = c.id) AS versions
       FROM phis.site_content c
       WHERE c.site_id = $1 AND c.instance_id = $2`,
      [site.id, instanceId],
    );
    return rows[0] ?? null;
  }

  async function storedTreeText(path: string) {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ tree_json: { contentWidgets: Array<Record<string, unknown>> } }>(
      `SELECT r.tree_json
       FROM phis.site_page_scopes s
       JOIN phis.site_page_revisions r ON r.id = s.published_revision_id
       WHERE s.site_id = $1 AND s.path = $2`,
      [site.id, path],
    );
    return rows[0]?.tree_json.contentWidgets[0] ?? null;
  }

  it("keeps the Builder's placeholder off the live Site until the content is published", async () => {
    const { path, ids } = await createPage("Lorem ipsum");

    const stored = await storedTreeText(path);
    expect(stored?.config).toEqual({});
    expect(stored).not.toHaveProperty("contentId");
    expect(stored).not.toHaveProperty("contentVersionId");

    const live = await liveWidget(path, ids.text);
    expect(live.resolvedContent).toBeNull();
    expect(live.config.text).toBeUndefined();

    const draft = await draftWidget(path, ids.text);
    expect(draft.config.text).toBe("Lorem ipsum");
    expect(draft.contentVersionId).not.toBeNull();

    const row = await contentRow(ids.text);
    const published = await publishSiteWidgetContents({
      siteId: site.id,
      items: [{ contentId: row!.id, versionId: row!.current_version_id! }],
    });
    expect(published.ok).toBe(true);
    expect((await liveWidget(path, ids.text)).resolvedContent?.textFields.text?.source).toBe("Lorem ipsum");
  });

  it("saves a Widget that never had a value with its binding, and writes its content once it has one", async () => {
    const path = `/pgtest-content-${Math.random().toString(36).slice(2)}`;
    const ids = { root: draftId(), text: draftId() };
    const created = await saveSitePageDraftRevision(site.id, pageInput(path, ids, undefined, null), { createOnly: true });
    await save(path, ids, "  ", null);
    expect(await contentRow(ids.text)).toBeNull();
    expect((await draftWidget(path, ids.text)).contentBinding).toEqual({ storage: "text", sourceField: "text" });

    await save(path, ids, "Getippt", null);
    const typed = await contentRow(ids.text);
    expect(typed!.versions).toBe(1);

    // Back to the revision in which it was still empty: the content stays, and its version comes with it.
    const address = { kind: "path" as const, path };
    await restoreSiteRevision(site.id, { kind: "page", areaMask: 1, address, revisionId: created.revisionId });
    const restored = await draftWidget(path, ids.text);
    expect(restored.config.text).toBe("Getippt");
    expect(restored.contentVersionId).toBe(typed!.current_version_id);
    await save(path, ids, "Neu", restored.contentVersionId!);
    expect((await contentRow(ids.text))!.versions).toBe(2);
  });

  it("publishes structure without the text a draft changed, and the text without the structure", async () => {
    const { path, ids } = await createPage("Eins");
    const first = await contentRow(ids.text);
    await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: first!.id, versionId: first!.current_version_id! }] });

    const saved = await save(path, ids, "Zwei", first!.current_version_id);
    await publishSitePageRevision(site.id, { texts: { mode: "none" }, areaMask: 1, address: { kind: "path", path }, revisionId: saved.revisionId });
    expect((await liveWidget(path, ids.text)).resolvedContent?.textFields.text?.source).toBe("Eins");

    const second = await contentRow(ids.text);
    expect(second!.current_version_id).not.toBe(first!.current_version_id);
    await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: second!.id, versionId: second!.current_version_id! }] });
    expect((await liveWidget(path, ids.text)).resolvedContent?.textFields.text?.source).toBe("Zwei");

    await withdrawSiteWidgetContent({ siteId: site.id, contentId: second!.id });
    expect((await liveWidget(path, ids.text)).resolvedContent).toBeNull();
  });

  it("answers each save with the versions the next one builds on, unchanged Widgets included", async () => {
    const path = `/pgtest-content-${Math.random().toString(36).slice(2)}`;
    const ids = { root: draftId(), text: draftId() };
    const other = draftId();
    const created = await saveSitePageDraftRevision(
      site.id,
      pageInput(path, ids, "Eins", null, null, [{ id: other, text: "Daneben" }]),
      { createOnly: true },
    );
    expect(created.contentVersions).toEqual({
      [ids.text]: (await contentRow(ids.text))!.current_version_id,
      [other]: (await contentRow(other))!.current_version_id,
    });

    const change = (text: string, versions: Record<string, number>, draft: typeof created.draft) =>
      saveSitePageDraftRevision(site.id, {
        ...pageInput(path, ids, text, versions[ids.text]!, null, [{ id: other, text: "Daneben", base: versions[other]! }]),
        draft,
      });
    const second = await change("Zwei", created.contentVersions, created.draft);
    expect(second.contentVersions[ids.text]).toBe((await contentRow(ids.text))!.current_version_id);
    expect(second.contentVersions[ids.text]).not.toBe(created.contentVersions[ids.text]);
    expect(second.contentVersions[other]).toBe(created.contentVersions[other]);

    const third = await change("Drei", second.contentVersions, second.draft);
    expect((await contentRow(ids.text))!.versions).toBe(3);
    expect(third.contentVersions[ids.text]).toBe((await contentRow(ids.text))!.current_version_id);
  });

  it("keeps a writer who left a value as read on the version they read", async () => {
    const { path, ids } = await createPage("Gelesen");
    const read = (await contentRow(ids.text))!.current_version_id!;
    await withPhiTestClient(async (client) => {
      await client.query("BEGIN");
      await writeSiteWidgetContentWithClient(client, {
        siteId: site.id,
        instanceId: ids.text,
        storage: "text",
        value: "Von jemand anderem",
        baseVersionId: read,
        slug: `pgtest-${ids.text}`,
        referenceAreaId: 1,
      });
      await client.query("COMMIT");
    });

    const unchanged = await save(path, ids, "Gelesen", read);
    expect(unchanged.contentVersions).toEqual({ [ids.text]: read });
    await expect(save(path, ids, "Meins", read)).rejects.toBeInstanceOf(SiteContentConflictError);
  });

  it("writes no version for a save that did not change the text", async () => {
    const { path, ids } = await createPage("Gleich");
    const before = await contentRow(ids.text);
    await save(path, ids, "Gleich", before!.current_version_id);
    await save(path, ids, undefined, before!.current_version_id);
    expect((await contentRow(ids.text))!.versions).toBe(before!.versions);
  });

  it("refuses a changed text that does not build on the current version, and lets an unchanged one pass", async () => {
    const { path, ids } = await createPage("Basis");
    const base = (await contentRow(ids.text))!.current_version_id!;
    await save(path, ids, "Autorin", base);
    const before = await contentRow(ids.text);

    await expect(save(path, ids, "Builder", base))
      .rejects.toBeInstanceOf(SiteContentConflictError);
    expect((await contentRow(ids.text))!.current_version_id).toBe(before!.current_version_id);

    // The Builder still holds the text they read; their structure save must not be refused for it.
    await save(path, ids, "Basis", base);
    expect((await contentRow(ids.text))!.current_version_id).toBe(before!.current_version_id);
    expect((await draftWidget(path, ids.text)).config.text).toBe("Autorin");
  });

  it("keeps a submission on the version that was submitted, and clears it with the publish", async () => {
    const { path, ids } = await createPage("Eingereicht");
    const submittedVersion = (await contentRow(ids.text))!.current_version_id!;
    const row = await contentRow(ids.text);
    expect((await submitSiteWidgetContents({ siteId: site.id, items: [{ contentId: row!.id, versionId: submittedVersion + 999 }] })).ok)
      .toBe(false);
    expect((await submitSiteWidgetContents({ siteId: site.id, items: [{ contentId: row!.id, versionId: submittedVersion }] })).ok)
      .toBe(true);

    await save(path, ids, "Weitergeschrieben", submittedVersion);
    const after = await contentRow(ids.text);
    expect(after!.submitted_version_id).toBe(submittedVersion);
    expect(after!.current_version_id).not.toBe(submittedVersion);

    await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: row!.id, versionId: submittedVersion }] });
    const published = await contentRow(ids.text);
    expect(published!.submitted_version_id).toBeNull();
    expect((await liveWidget(path, ids.text)).resolvedContent?.textFields.text?.source).toBe("Eingereicht");
  });

  it("moves the Site read marker on a content publish and not on a save", async () => {
    const pool = await requirePhiTestDatabase();
    const marker = async () => (await pool.query<{ marker: string }>(
      `SELECT marker::text FROM phis.site_read_marker WHERE site_id = $1`,
      [site.id],
    )).rows[0]?.marker ?? null;
    const { path, ids } = await createPage("Markiert");
    const row = await contentRow(ids.text);

    const beforeSave = await marker();
    await save(path, ids, "Markiert neu", row!.current_version_id);
    expect(await marker()).toBe(beforeSave);

    const current = (await contentRow(ids.text))!.current_version_id!;
    await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: row!.id, versionId: current }] });
    expect(await marker()).not.toBe(beforeSave);
  });

  it("sweeps the content of a removed Site widget, never a preset node's", async () => {
    const presetId = createPhiPresetCmsInstanceId({
      domain: "page",
      ownerModuleId: "@phis/pgtest",
      presetKey: "widget-content",
      nodeKey: `widget/${Math.random()}`,
    });
    const orphanId = draftId();
    await withPhiTestClient(async (client) => {
      await client.query("BEGIN");
      for (const instanceId of [presetId, orphanId]) {
        await writeSiteWidgetContentWithClient(client, {
          siteId: site.id,
          instanceId,
          storage: "text",
          value: "Verwaist",
          baseVersionId: null,
          slug: `pgtest-${instanceId}`,
          referenceAreaId: 1,
        });
      }
      await deleteOrphanedSiteWidgetContentWithDb(client, site.id, [presetId, orphanId]);
      await client.query("COMMIT");
    });
    expect(await contentRow(presetId)).not.toBeNull();
    expect(await contentRow(orphanId)).toBeNull();
  });

  it("locks the Widgets a save drops with those it writes, so a content publish naming one cannot deadlock", async () => {
    const path = `/pgtest-lock-${Math.random().toString(36).slice(2)}`;
    const root = draftId();
    const dropped = draftId();
    const kept = draftId();
    // The dropped Widget's row is made first, so it has the lower id and a batch takes it first.
    const created = await saveSitePageDraftRevision(
      site.id,
      pageInput(path, { root, text: dropped }, "One", null, null, [{ id: kept, text: "One" }]),
      { createOnly: true },
    );
    const first = (await contentRow(dropped))!;
    const second = (await contentRow(kept))!;
    expect(first.id).toBeLessThan(second.id);
    const pool = await requirePhiTestDatabase();

    await withPhiTestClient(async (client) => {
      await client.query("BEGIN");
      const lock = (id: number) => client.query("SELECT 1 FROM phis.site_content WHERE id = $1 FOR UPDATE", [id]);
      await lock(first.id);
      const saving = saveSitePageDraftRevision(site.id, {
        ...pageInput(path, { root, text: kept }, "Two", created.contentVersions[kept]!),
        draft: created.draft,
      });
      await vi.waitFor(async () => expect((await pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND query LIKE '%site_content%'`)).rowCount).toBeGreaterThan(0));
      await lock(second.id);
      await client.query("COMMIT");
      await expect(saving).resolves.toMatchObject({ contentVersions: { [kept]: expect.any(Number) } });
    });
  });

  it("takes a Module's Page back to its preset, keeping the content of the preset's nodes", async () => {
    const preset = { ownerModuleId: "@phis/pgtest/content", presetKey: `reset-${Math.random()}`, sourcePresetVersion: 1 };
    const presetNode = (nodeKey: string) => createPhiPresetCmsInstanceId({
      domain: "page",
      ownerModuleId: preset.ownerModuleId,
      presetKey: preset.presetKey,
      nodeKey,
    });
    const ids = { root: presetNode("layout/root"), text: presetNode("widget/text") };
    const added = draftId();
    const saved = await saveSitePageDraftRevision(
      site.id,
      pageInput("/", ids, "Shipped text", null, preset, [{ id: added, text: "Added by the Builder" }]),
    );
    await publishSitePageRevision(site.id, { texts: { mode: "none" },
      areaMask: 1,
      address: { kind: "preset", ownerModuleId: preset.ownerModuleId, presetKey: preset.presetKey },
      revisionId: saved.revisionId,
    });
    // A preset node keeps its shipped text in the tree; the Site's own Widget got a row.
    expect(await contentRow(ids.text)).toBeNull();
    expect(await contentRow(added)).not.toBeNull();

    // The Editor writes content for the preset's node, as an Author would.
    await withPhiTestClient(async (client) => {
      await client.query("BEGIN");
      await writeSiteWidgetContentWithClient(client, {
        siteId: site.id,
        instanceId: ids.text,
        storage: "text",
        value: "Written by an Author",
        baseVersionId: null,
        slug: `pgtest-${ids.text}`,
        referenceAreaId: 1,
      });
      await client.query("COMMIT");
    });

    expect(await deleteSitePageOverride(site.id, { areaMask: 1, sourcePreset: preset })).toEqual({ deleted: true });
    expect(await contentRow(ids.text)).not.toBeNull();
    expect(await contentRow(added)).toBeNull();
    const pool = await requirePhiTestDatabase();
    const { rowCount } = await pool.query(
      `SELECT 1 FROM phis.site_page_scopes WHERE site_id = $1 AND owner_module_id = $2 AND preset_key = $3`,
      [site.id, preset.ownerModuleId, preset.presetKey],
    );
    expect(rowCount).toBe(0);
  });

  it("clears an image as a version without an asset, through the draft, the publish and the transfer", async () => {
    const path = `/pgtest-image-${Math.random().toString(36).slice(2)}`;
    const ids = { root: draftId(), text: draftId() };
    const binding = { storage: "asset" as const, sourceField: "assetId" };
    const asset = await createPhiTestAsset(site, `pgtest-image-${ids.text}`);
    const input = (assetId: number | null | undefined, base: number | null) => {
      const value = pageInput(path, ids, undefined, base);
      value.contentWidgets![0] = {
        ...value.contentWidgets![0]!,
        config: assetId === undefined ? {} : { assetId },
        contentBinding: binding,
      };
      return value;
    };
    const address = { kind: "path" as const, path };
    const created = await saveSitePageDraftRevision(site.id, input(asset, null), { createOnly: true });
    await publishSitePageRevision(site.id, { texts: { mode: "none" }, areaMask: 1, address, revisionId: created.revisionId });
    const first = (await contentRow(ids.text))!;
    await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: first.id, versionId: first.current_version_id! }] });

    const clear = (baseVersionId: number) => saveSiteWidgetContent({
      siteId: site.id, instanceId: ids.text, storage: "asset", value: null, baseVersionId,
      slug: "unused", referenceAreaId: 1,
    });
    // A base that is no version of this content is a conflict, not a version without an image.
    await expect(clear(2_000_000_000)).rejects.toBeInstanceOf(SiteContentConflictError);
    const cleared = await clear(first.current_version_id!);
    expect(cleared).toMatchObject({ written: true, value: null });
    expect(await clear(cleared.versionId)).toMatchObject({ written: false, versionId: cleared.versionId });
    expect((await liveWidget(path, ids.text)).resolvedContent?.assetId).toBe(asset);

    // The Builder's draft reads the cleared value and hands it back.
    expect((await draftWidget(path, ids.text)).config).toMatchObject({ assetId: null });
    const draft = await saveSitePageDraftRevision(site.id, input(null, cleared.versionId));
    expect(draft.contentVersions).toEqual({ [ids.text]: cleared.versionId });
    expect((await contentRow(ids.text))!.versions).toBe(2);

    await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: first.id, versionId: cleared.versionId }] });
    expect((await liveWidget(path, ids.text)).resolvedContent).toMatchObject({ assetId: null });

    await withPhiTestClient(async (client) => {
      expect((await readSiteTransferContentWithDb(client, site.id, [{ instanceId: ids.text, storage: "asset" }])).get(ids.text))
        .toEqual({ value: null, published: true, withdrawn: false });
    });
  });

  describe("an Image a Builder removed while the tree did not bind it", () => {
    const binding = { storage: "asset" as const, sourceField: "assetId" };

    /** The data a 0.17 Builder left: an unbound stored and published tree, a row with a published picture. */
    async function removedPicture() {
      const path = `/pgtest-stale-${Math.random().toString(36).slice(2)}`;
      const ids = { root: draftId(), text: draftId() };
      const old = await createPhiTestAsset(site, `pgtest-stale-${ids.text}`);
      const input = (config: Record<string, unknown>, base: number | null, bound = true) => {
        const value = pageInput(path, ids, undefined, base);
        const { contentBinding: _text, ...widget } = value.contentWidgets![0]!;
        value.contentWidgets![0] = { ...widget, config, ...(bound ? { contentBinding: binding } : {}) };
        return value;
      };
      const address = { kind: "path" as const, path };
      const save = async (value: ReturnType<typeof input>) => {
        const current = await getSiteCurrentPageDraft(site.id, { areaMask: 1, address });
        return saveSitePageDraftRevision(site.id, { ...value, ...(current ? { draft: current.draft } : {}) });
      };
      const publish = (revisionId: number, withheldContentIds: number[] = []) => publishSitePageRevision(site.id, {
        areaMask: 1, address, revisionId,
        texts: { mode: "current", actorUserId: null, confirmedVersionIds: [], withheldContentIds },
      });
      const first = await save(input({ assetId: old }, null));
      await publish(first.revisionId);
      const removed = await save(input({ sourceKind: "url" }, null, false));
      await publish(removed.revisionId);
      const row = (await contentRow(ids.text))!;
      expect(row.published_version_id).toBe(row.current_version_id);
      const live = async () => (await liveWidget(path, ids.text)).resolvedContent?.assetId ?? null;
      return { ids, old, input, save, publish, row, live };
    }

    it.each([
      ["states no image", { assetId: null }],
      ["states nothing", {}],
    ])("does not come back when the save that binds it %s", async (_name, config) => {
      const page = await removedPicture();
      const saved = await page.save(page.input(config, page.row.current_version_id));
      const row = (await contentRow(page.ids.text))!;
      expect(row).toMatchObject({ published_version_id: null, submitted_version_id: null, versions: 2 });
      expect(saved.contentVersions).toEqual({ [page.ids.text]: row.current_version_id });
      // There is nothing published to withhold it for.
      await expect(page.publish(saved.revisionId, [row.id])).rejects.toBeInstanceOf(SiteTextWithheldError);
      await page.publish(saved.revisionId);
      expect(await page.live()).toBeNull();
      // An Author puts a picture in afterwards, as into any Image.
      const author = await createPhiTestAsset(site, `pgtest-author-${page.ids.text}`);
      const written = await saveSiteWidgetContent({
        siteId: site.id, instanceId: page.ids.text, storage: "asset", value: author,
        baseVersionId: row.current_version_id, slug: "unused", referenceAreaId: 1,
      });
      await publishSiteWidgetContents({ siteId: site.id, items: [{ contentId: row.id, versionId: written.versionId }] });
      expect(await page.live()).toBe(author);
    });

    it("shows the picture the binding save picks, and never the removed one", async () => {
      const page = await removedPicture();
      const next = await createPhiTestAsset(site, `pgtest-next-${page.ids.text}`);
      const saved = await page.save(page.input({ assetId: next }, page.row.current_version_id));
      expect(await contentRow(page.ids.text)).toMatchObject({ published_version_id: null });
      await page.publish(saved.revisionId);
      expect(await page.live()).toBe(next);
    });

    it("leaves an Image the stored tree already binds as it was", async () => {
      const page = await removedPicture();
      await page.publish((await page.save(page.input({ assetId: page.old }, page.row.current_version_id))).revisionId);
      const before = (await contentRow(page.ids.text))!;
      await page.save(page.input({}, before.current_version_id));
      expect(await contentRow(page.ids.text)).toEqual(before);
      await page.save(page.input({ assetId: null }, before.current_version_id));
      expect(await contentRow(page.ids.text))
        .toMatchObject({ published_version_id: before.published_version_id, versions: before.versions + 1 });
    });

    it("leaves the live picture alone while only a Working Draft held the Widget unbound", async () => {
      const page = await removedPicture();
      await page.publish((await page.save(page.input({ assetId: page.old }, page.row.current_version_id))).revisionId);
      const before = (await contentRow(page.ids.text))!;
      await page.save(page.input({ sourceKind: "url" }, null, false));
      await page.save(page.input({}, before.current_version_id));
      expect(await contentRow(page.ids.text)).toEqual(before);
      expect(await page.live()).toBe(page.old);
    });

    it("does not come back in an Area shell either", async () => {
      const preset = { ownerModuleId: "@phis/pgtest/shell-image", presetKey: "shell", sourcePresetVersion: 1 };
      const areaId = () => createPhiDraftCmsInstanceId({ domain: "area", draftRevisionId: 7, sequence: ++sequence });
      const ids = { header: areaId(), footer: areaId(), image: areaId() };
      const old = await createPhiTestAsset(site, `pgtest-shell-${ids.image}`);
      const layout = (id: string) => ({
        id, parentLayoutNodeId: null, widgetType: "@phis/ui/modules/core/layouts/flex-vertical",
        slotIndex: 0, status: 1, visibilityMask: 1, config: {},
      });
      const save = async (config: Record<string, unknown>, base: number | null, bound = true) => {
        const draft = await getSiteCurrentAreaDraft(site.id, { areaMask: 1, sourcePreset: preset });
        const validated = validateCmsAreaPresetWriteInput({
          area: "public",
          sourcePreset: preset,
          preset: { config: {} },
          regions: [
            { regionType: PhiCmsRegionType.HeaderMain, rootLayoutNodeId: ids.header },
            { regionType: PhiCmsRegionType.Footer, rootLayoutNodeId: ids.footer },
          ],
          overlays: [],
          layoutNodes: [layout(ids.header), layout(ids.footer)],
          contentWidgets: [{
            id: ids.image,
            parentLayoutNodeId: ids.footer,
            widgetType: "@phis/ui/modules/core/widgets/image",
            slotIndex: 0,
            status: 1,
            visibilityMask: 1,
            config,
            contentVersionId: base,
            ...(bound ? { contentBinding: binding } : {}),
          }],
          controllerSettings: [],
          ...(draft ? { draft: draft.draft } : {}),
        });
        if (!validated.ok) throw new Error(`${validated.error} ${validated.details?.join(" ")}`);
        return saveSiteAreaDraftRevision(site.id, validated.value);
      };
      // These saves name no writer, so a change to a published picture is confirmed as another's.
      const publish = async (revisionId: number) => publishSiteAreaRevision(site.id, {
        areaMask: 1, sourcePreset: preset, revisionId,
        texts: {
          mode: "current",
          actorUserId: null,
          confirmedVersionIds: [(await contentRow(ids.image))!.current_version_id!],
          withheldContentIds: [],
        },
      });
      const live = async () => {
        const read = await getSiteAreaLiveRead(site.id, 1, { sourcePreset: preset });
        const widget = read.preset?.contentWidgets.find((entry) => entry.id === ids.image);
        if (!widget) throw new Error("No live shell Image.");
        return widget.resolvedContent?.assetId ?? null;
      };

      // 0.17 data: the picture published, then the tree published with the Widget unbound.
      await publish((await save({ assetId: old }, null)).revisionId);
      await publish((await save({ sourceKind: "url" }, null, false)).revisionId);
      const stale = (await contentRow(ids.image))!;
      expect(stale.published_version_id).toBe(stale.current_version_id);

      const first = await save({}, stale.current_version_id);
      const bound = (await contentRow(ids.image))!;
      expect(bound).toMatchObject({ published_version_id: null, submitted_version_id: null, versions: 2 });
      await publish(first.revisionId);
      expect(await live()).toBeNull();

      const next = await createPhiTestAsset(site, `pgtest-shell-next-${ids.image}`);
      await publish((await save({ assetId: next }, bound.current_version_id)).revisionId);
      const picked = (await contentRow(ids.image))!;
      // A second save keeps the bound value.
      await publish((await save({}, picked.current_version_id)).revisionId);
      expect(await contentRow(ids.image)).toEqual(picked);
      expect(await live()).toBe(next);

      // A removed image stays removed.
      await publish((await save({ assetId: null }, picked.current_version_id)).revisionId);
      expect(await live()).toBeNull();
      const removed = (await contentRow(ids.image))!;
      await publish((await save({}, removed.current_version_id)).revisionId);
      expect(await contentRow(ids.image)).toEqual(removed);
      expect(await live()).toBeNull();
    });
  });
});
