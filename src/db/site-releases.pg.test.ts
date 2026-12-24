import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestPageScope,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  withPhiTestClient,
  type PhiTestSite,
} from "../../test/pg/harness";
import { createPhiDraftCmsInstanceId } from "@/lib/cms/instance-id";
import { validateCmsPageWriteInput } from "@/lib/cms/write-validation";
import { saveSiteContentEntryDraft, submitSiteContentEntry } from "./site-content-entries";
import { changeSitePagePath, listSitePageScopes, publishSitePageRevision, saveSitePageDraftRevision } from "./site-pages";
import { listSiteReleases } from "./site-releases";
import { submitSiteRevision } from "./site-submissions";
import { SiteSubmissionChangedError } from "./site-tree-texts";
import { submitSiteWidgetContents, writeSiteWidgetContentWithClient } from "./site-widget-content";

/** The Publisher's queue: what was submitted, and nothing that was merely saved (CONTENT.md, Submission). */
describe("the Publisher's queue against PostgreSQL", () => {
  let site: PhiTestSite;
  let aboutScopeId: number;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("releases");
    aboutScopeId = await createPhiTestPageScope(site, "/about");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  async function writeText(instanceId: string, value: string) {
    return withPhiTestClient(async (client) => {
      await client.query("BEGIN");
      const result = await writeSiteWidgetContentWithClient(client, {
        siteId: site.id,
        instanceId,
        storage: "text",
        value,
        baseVersionId: null,
        slug: `pgtest-${instanceId}`,
        referenceAreaId: 1,
        place: { scope: "page", area: "public", pageScopeId: aboutScopeId, ownerModuleId: null, presetKey: null },
      });
      await client.query("COMMIT");
      return result;
    });
  }

  it("lists a Page that only waits with a new address once it is submitted, and releases it", async () => {
    const validated = validateCmsPageWriteInput({
      area: "public",
      path: "/before",
      sourcePreset: null,
      page: { status: 1, flags: 0 },
      overlays: [],
      layoutNodes: [],
      contentWidgets: [],
      controllerSettings: [],
    });
    if (!validated.ok) throw new Error(validated.details?.join(" "));
    const saved = await saveSitePageDraftRevision(site.id, validated.value);
    // A Working Draft nobody submitted waits for nobody.
    expect((await listSiteReleases(site.id)).filter((item) => item.kind === "page")).toEqual([]);
    const address = { kind: "path" as const, path: "/before" };
    await publishSitePageRevision(site.id, { areaMask: 1, address, texts: { mode: "none" } });
    const scope = (await listSitePageScopes(site.id, 1)).find((entry) => entry.path === "/before")!;
    await changeSitePagePath(site.id, 1, scope.id, "/after");
    await submitSiteRevision(site.id, {
      kind: "page", areaMask: 1, address, revisionId: saved.revisionId, userId: null,
    });

    const page = (await listSiteReleases(site.id)).find((item) => item.kind === "page");
    expect(page).toMatchObject({
      path: "/before", pendingPath: "/after", change: "address", revisionId: saved.revisionId, draftAhead: false,
    });
    const release = {
      areaMask: 1,
      address,
      revisionId: saved.revisionId,
      texts: { mode: "submitted" as const, confirmedVersionIds: [] },
    };
    await expect(publishSitePageRevision(site.id, { ...release, pendingPath: "/elsewhere" }))
      .rejects.toBeInstanceOf(SiteSubmissionChangedError);
    await expect(publishSitePageRevision(site.id, { ...release, pendingPath: "/after" }))
      .resolves.toMatchObject({ moved: { movedFrom: "/before", movedTo: "/after" } });
    expect((await listSiteReleases(site.id)).filter((item) => item.kind === "page")).toEqual([]);
  });

  it("counts a Widget whose image is cleared among those that would show nothing", async () => {
    const instanceId = createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 11, sequence: 1 });
    const scopeId = await createPhiTestPageScope(site, "/picture");
    const root = createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 11, sequence: 2 });
    const validated = validateCmsPageWriteInput({
      area: "public",
      path: "/picture",
      sourcePreset: null,
      page: { status: 1, flags: 0, contentRootLayoutNodeId: root },
      overlays: [],
      layoutNodes: [{
        id: root, parentLayoutNodeId: null, widgetType: "@phis/ui/modules/core/layouts/flex-vertical",
        slotIndex: 0, status: 1, visibilityMask: 1, config: {}, params: {},
      }],
      contentWidgets: [{
        id: instanceId, parentLayoutNodeId: root, widgetType: "@phis/ui/modules/core/widgets/image",
        slotIndex: 0, status: 1, visibilityMask: 1, config: { assetId: null }, params: {},
        contentBinding: { storage: "asset", sourceField: "assetId" },
      }],
      controllerSettings: [],
    });
    if (!validated.ok) throw new Error(validated.details?.join(" "));
    await withPhiTestClient(async (client) => {
      await client.query("BEGIN");
      await writeSiteWidgetContentWithClient(client, {
        siteId: site.id, instanceId, storage: "asset", value: null, baseVersionId: null,
        slug: `pgtest-${instanceId}`, referenceAreaId: 1,
        place: { scope: "page", area: "public", pageScopeId: scopeId, ownerModuleId: null, presetKey: null },
      });
      await client.query("COMMIT");
    });
    const address = { kind: "path" as const, path: "/picture" };
    const saved = await saveSitePageDraftRevision(site.id, validated.value);
    await submitSiteRevision(site.id, {
      kind: "page", areaMask: 1, address, revisionId: saved.revisionId, userId: null,
    });

    const page = (await listSiteReleases(site.id)).find((item) => item.kind === "page" && item.path === "/picture");
    expect(page).toMatchObject({ emptyTexts: 1 });
  });

  it("lists submitted content with where it is shown, and leaves saved-only content out", async () => {
    const submitted = createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 9, sequence: 1 });
    const saved = createPhiDraftCmsInstanceId({ domain: "page", draftRevisionId: 9, sequence: 2 });
    const first = await writeText(submitted, "Über uns, neu geschrieben");
    await writeText(saved, "Nur gespeichert");
    await submitSiteWidgetContents({ siteId: site.id, items: [{ contentId: first.contentId, versionId: first.versionId }] });

    const entry = await saveSiteContentEntryDraft({
      kind: "news", siteId: site.id, slug: "queued", title: "Queued entry", content: "Body.",
    });
    if (!entry.ok) throw new Error("save failed");
    await submitSiteContentEntry({ kind: "news", siteId: site.id, contentId: entry.contentId, versionId: entry.versionId });

    const items = await listSiteReleases(site.id);
    const content = items.filter((item) => item.kind === "content");
    expect(content).toHaveLength(1);
    expect(content[0]).toMatchObject({
      instanceId: submitted,
      storage: "text",
      submittedVersionId: first.versionId,
      preview: "Über uns, neu geschrieben",
      place: { scope: "page", area: "public", path: "/about" },
    });
    expect(items.find((item) => item.kind === "entry")).toMatchObject({
      entryKind: "news",
      contentId: entry.contentId,
      title: "Queued entry",
    });
  });
});
