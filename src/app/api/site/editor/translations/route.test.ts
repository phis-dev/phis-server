import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

const deleteSiteTranslations = vi.fn(async () => [{ msgId: 1, locale: "de" }]);
const listSiteTranslationContexts = vi.fn(async () => [{ context: "web:ui", count: 2 }]);
vi.mock("@/db/translations", () => ({
  PHI_SITE_TRANSLATION_BULK_LIMIT: 200,
  listSiteTranslationContexts: (...args: unknown[]) => listSiteTranslationContexts(...(args as [])),
  listSiteTranslationEditorRows: async () => ({ rows: [], total: 0, page: 1, pageSize: 1 }),
  deleteSiteTranslations: (...args: unknown[]) => deleteSiteTranslations(...(args as [])),
}));
vi.mock("@/db/sites", () => ({ getSiteRuntimeConfig: async () => ({ availableLocales: [{ code: "en" }, { code: "de" }] }) }));
vi.mock("@/lib/guards/site-admin-api", () => {
  const guard = async () => ({ context: { site: { id: 7, key: "example", sourceLocale: "en" }, session: { userId: 3 } }, error: null });
  return {
    requireSiteAuthorApiContext: guard,
    requireSitePublisherApiContext: guard,
    requireSiteReviewApiContext: guard,
  };
});
vi.mock("@/lib/log", () => ({ logRuntimeEvent: () => undefined }));

import { DELETE, GET, PATCH } from "./route";

const call = (query: string) => DELETE(new NextRequest(`https://core.test/api/site/editor/translations?${query}`, { method: "DELETE" }));

describe("reading editor translations", () => {
  const read = async (query: string) =>
    (await GET(new NextRequest(`https://core.test/api/site/editor/translations?${query}`))).json();

  it("counts the contexts only when asked for them", async () => {
    expect(await read("page=1")).not.toHaveProperty("contexts");
    expect(listSiteTranslationContexts).not.toHaveBeenCalled();
    await expect(read("page=1&contexts=1")).resolves.toMatchObject({ contexts: [{ context: "web:ui", count: 2 }] });
    expect(listSiteTranslationContexts).toHaveBeenCalledWith(7);
  });
});

describe("deleting several editor translations", () => {
  it("deletes the variants named in one call and answers those it did not", async () => {
    const response = await call("id=1%3Ade&id=2%3Ade&id=nonsense");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ deletedCount: 1, failedIds: ["2:de", "nonsense"] });
    expect(deleteSiteTranslations).toHaveBeenCalledWith({
      siteId: 7,
      rows: [expect.objectContaining({ msgId: 1, locale: "de" }), expect.objectContaining({ msgId: 2, locale: "de" })],
    });
  });

  it("refuses more than the bulk limit", async () => {
    const response = await call(Array.from({ length: 201 }, (_, index) => `id=${index + 1}%3Ade`).join("&"));
    expect(response.status).toBe(400);
  });
});

describe("writing editor translations", () => {
  it("refuses a body past 32 MiB with 413", async () => {
    const response = await PATCH(new NextRequest("https://core.test/api/site/editor/translations", {
      method: "PATCH",
      headers: { "content-length": String(33 * 1024 * 1024) },
      body: "{}",
    }));
    expect(response.status).toBe(413);
  });
});
