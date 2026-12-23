import { describe, expect, it, vi } from "vitest";

const discard = vi.hoisted(() => vi.fn());
const publish = vi.hoisted(() => vi.fn());
const saveArea = vi.hoisted(() => vi.fn());
const draftHead = vi.hoisted(() => vi.fn());
const draftTree = vi.hoisted(() => vi.fn());
const navigationDraft = vi.hoisted(() => vi.fn());
const themeDraft = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/db/site-pages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-pages")>()),
  deleteSitePageDraftRevision: discard,
  publishSitePageRevision: publish,
  saveSiteAreaDraftRevision: saveArea,
  getSiteCurrentPageDraftHead: draftHead,
  getSiteCurrentPageDraft: draftTree,
}));
vi.mock("@/db/site-navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-navigation")>()),
  getSiteCurrentNavigationDraft: navigationDraft,
}));
vi.mock("@/db/site-theme", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-theme")>()),
  getSiteCurrentThemeDraft: themeDraft,
}));
vi.mock("@/lib/cms/write-validation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cms/write-validation")>()),
  validateCmsAreaPresetWriteInput: () => ({ ok: true, value: { area: "public", areaMask: 1 } }),
}));
vi.mock("@/lib/guards/site-admin-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/guards/site-admin-api")>()),
  requireSiteBuilderApiContext: async () => ({ context: { site: { id: 1, key: "site" } }, error: null }),
  requireSitePublisherApiContext: async () => ({ context: { site: { id: 1, key: "site" } }, error: null }),
  requireSiteReviewApiContext: async () => ({ context: { site: { id: 1, key: "site" } }, error: null }),
}));

import { NextRequest } from "next/server";

import { SitePagePathChangeError } from "@/db/site-pages";
import { SiteCmsDeadReferenceError } from "@/db/site-cms-references";
import { SiteContentPrivateAssetError, SiteWidgetContentMissingError } from "@/db/site-widget-content";

import {
  handleSiteCmsNavigationDraftRead,
  handleSiteCmsNavigationPublish,
  handleSiteCmsNavigationWrite,
} from "./site-cms-navigation-route";
import { handleSiteCmsThemeDraftRead, handleSiteCmsThemeWrite } from "./site-cms-theme-route";
import {
  handleSiteCmsAreaWrite,
  handleSiteCmsPageDelete,
  handleSiteCmsPageDraftRead,
  handleSiteCmsPagePublish,
} from "./site-cms-write-route";

describe("a Page route refuses an Area it does not know", () => {
  it("instead of discarding the Public draft of that path", async () => {
    const response = await handleSiteCmsPageDelete(
      new NextRequest("http://localhost/api/site/cms/page?area=ap&path=/x", { method: "DELETE" }),
    );

    expect(response.status).toBe(400);
    expect(discard).not.toHaveBeenCalled();
  });
});

describe("a publish refuses a revisionId it cannot read", () => {
  it.each(["12a", "12.5", "0", "-1"])("instead of publishing the open Draft for %s", async (value) => {
    const response = await handleSiteCmsPagePublish(
      new NextRequest(`http://localhost/api/site/cms/page/publish?area=public&path=/x&revisionId=${value}`, {
        method: "POST",
      }),
    );

    expect(response.status).toBe(400);
    expect(publish).not.toHaveBeenCalled();
  });

  it("when the body names an object", async () => {
    const response = await handleSiteCmsPagePublish(
      new NextRequest("http://localhost/api/site/cms/page/publish?area=public&path=/x", {
        method: "POST",
        body: JSON.stringify({ revisionId: {} }),
      }),
    );

    expect(response.status).toBe(400);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("an Area save that names a private file", () => {
  it("is the request's fault, as on a Page", async () => {
    saveArea.mockRejectedValue(new SiteContentPrivateAssetError(7));
    const response = await handleSiteCmsAreaWrite(
      new NextRequest("http://localhost/api/site/cms/area", { method: "POST", body: "{}" }),
    );

    expect(response.status).toBe(400);
  });
});

describe("a refused Page path change", () => {
  const refusal = new SitePagePathChangeError("page_not_found", "Gone.");

  it("stays a server failure on an Area save", async () => {
    saveArea.mockRejectedValue(refusal);
    const response = await handleSiteCmsAreaWrite(
      new NextRequest("http://localhost/api/site/cms/area", { method: "POST", body: "{}" }),
    );

    expect(response.status).toBe(500);
  });

  it("is a conflict on a Page publish", async () => {
    publish.mockRejectedValue(refusal);
    const response = await handleSiteCmsPagePublish(
      new NextRequest("http://localhost/api/site/cms/page/publish?area=public&path=/x", { method: "POST" }),
    );

    expect(response.status).toBe(409);
  });
});

describe("a Navigation publish with a revisionId it cannot read", () => {
  it("is refused", async () => {
    const response = await handleSiteCmsNavigationPublish(
      new NextRequest("http://localhost/api/site/cms/navigation/publish?key=header&revisionId=12a", { method: "POST" }),
    );

    expect(response.status).toBe(400);
  });
});

describe("a write the writer can put right", () => {
  const write = () => handleSiteCmsAreaWrite(
    new NextRequest("http://localhost/api/site/cms/area", { method: "POST", body: "{}" }),
  );

  it("answers a reference to something gone with 409 and its code", async () => {
    saveArea.mockRejectedValue(new SiteCmsDeadReferenceError("CMS Page reference #3 does not exist in this Site."));
    const response = await write();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "cms_reference_missing" });
  });

  it("answers a Widget without its content with 400, naming the field", async () => {
    saveArea.mockRejectedValue(new SiteWidgetContentMissingError("config.text", "Widget 1 requires a non-empty config.text."));
    const response = await write();

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "cms_widget_content_missing", field: "config.text" });
  });
});

describe("a Page publish", () => {
  it("answers the revision only", async () => {
    publish.mockResolvedValue({ revisionId: 5, moved: null });
    const response = await handleSiteCmsPagePublish(
      new NextRequest("http://localhost/api/site/cms/page/publish?area=public&path=/x", { method: "POST" }),
    );

    expect(await response.json()).toEqual({ revisionId: 5 });
  });
});

describe("a draft read", () => {
  const read = (fields: string) => handleSiteCmsPageDraftRead(
    new NextRequest(`http://localhost/api/site/cms/page/draft?area=public&path=/x${fields}`),
  );

  it("answers the head alone for fields=head, without resolving the tree", async () => {
    const head = { revisionId: 5, version: 2, nextNodeSequence: 9, sourcePreset: null };
    draftHead.mockResolvedValue(head);
    const response = await read("&fields=head");

    expect(await response.json()).toEqual(head);
    expect(draftTree).not.toHaveBeenCalled();
  });

  it.each(["&fields=head", ""])("answers revisionId null where no draft is open (%j)", async (fields) => {
    draftHead.mockResolvedValue(null);
    draftTree.mockResolvedValue(null);
    const response = await read(fields);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revisionId: null });
  });

  it("refuses another value of fields", async () => {
    expect((await read("&fields=tree")).status).toBe(400);
  });

  it.each([
    ["navigation", handleSiteCmsNavigationDraftRead, "public:header"],
    ["theme", handleSiteCmsThemeDraftRead, "default"],
  ])("answers revisionId null where the %s has no draft", async (noun, handle, key) => {
    navigationDraft.mockResolvedValue(null);
    themeDraft.mockResolvedValue(null);
    const response = await handle(new NextRequest(`http://localhost/api/site/cms/${noun}/draft?key=${key}`));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revisionId: null });
  });
});

describe("a Navigation or Theme save that states no base revision", () => {
  it.each([
    ["navigation", handleSiteCmsNavigationWrite, { key: "public:header", overlay: {}, nextNodeSequence: 1 }],
    ["theme", handleSiteCmsThemeWrite, { key: "default", theme: {} }],
  ])("is refused (%s)", async (noun, handle, body) => {
    const response = await handle(
      new NextRequest(`http://localhost/api/site/cms/${noun}`, { method: "POST", body: JSON.stringify(body) }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "baseRevisionId must be a revision id or null." });
  });
});
