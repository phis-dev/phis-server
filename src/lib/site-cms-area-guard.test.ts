import { describe, expect, it, vi } from "vitest";

const discard = vi.hoisted(() => vi.fn());
const publish = vi.hoisted(() => vi.fn());
const saveArea = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/db/site-pages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-pages")>()),
  deleteSitePageDraftRevision: discard,
  publishSitePageRevision: publish,
  saveSiteAreaDraftRevision: saveArea,
}));
vi.mock("@/lib/cms/write-validation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cms/write-validation")>()),
  validateCmsAreaPresetWriteInput: () => ({ ok: true, value: { area: "public", areaMask: 1 } }),
}));
vi.mock("@/lib/guards/site-admin-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/guards/site-admin-api")>()),
  requireSiteBuilderApiContext: async () => ({ context: { site: { id: 1, key: "site" } }, error: null }),
  requireSitePublisherApiContext: async () => ({ context: { site: { id: 1, key: "site" } }, error: null }),
}));

import { NextRequest } from "next/server";

import { SitePagePathChangeError } from "@/db/site-pages";
import { SiteContentPrivateAssetError } from "@/db/site-widget-content";

import { handleSiteCmsNavigationPublish } from "./site-cms-navigation-route";
import { handleSiteCmsAreaWrite, handleSiteCmsPageDelete, handleSiteCmsPagePublish } from "./site-cms-write-route";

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
