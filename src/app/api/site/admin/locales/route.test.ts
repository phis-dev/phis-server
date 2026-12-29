import { describe, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn());
const updateLocales = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/db/translations", () => ({
  updateSiteTranslation: update,
  listSiteTranslationRows: async () => ({ rows: [], total: 0 }),
}));
vi.mock("@/db/sites", () => ({
  getSiteRuntimeConfig: async () => ({
    defaultLocale: "en",
    availableLocales: [{ code: "en", label: "English" }, { code: "de", label: "German" }, { code: "pt-BR", label: "Portuguese (Brazil)" }, { code: "zh-Hans", label: "Chinese" }],
  }),
  updateSiteLocales: updateLocales,
}));
vi.mock("@/lib/translation-locale-options", () => ({
  getConfiguredTranslationSupportedLocalesSync: () => ["en", "de", "pt", "zh", "af"],
}));
vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteAdminOnlyApiContext: async () => ({
    context: { site: { id: 1, key: "site", sourceLocale: "en" } },
    error: null,
  }),
}));

import { NextRequest } from "next/server";

import { PhiSiteLocaleRefusal } from "@/lib/locale";

import { GET, PATCH } from "./route";

describe("the Admin translation write", () => {
  it("refuses an emptied translation", async () => {
    const response = await PATCH(
      new NextRequest("http://localhost/api/site/admin/locales", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "translation", msgId: 4, locale: "de", translation: " " }),
      }),
    );

    expect(response.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("the Site's choice of locales", () => {
  it("offers every region of a supported language, and counts one as supported", async () => {
    const answer = await (await GET(new NextRequest("http://localhost/api/site/admin/locales?locale=pt-BR"))).json();
    expect(answer.site.targetLocales.map((option: { code: string }) => option.code)).toEqual(["de", "pt-BR", "zh-Hans"]);
    expect(answer.platformLocales.map((option: { code: string }) => option.code)).toEqual([
      "en", "en-GB", "en-US", "de", "de-DE", "de-AT", "de-CH", "pt", "pt-BR", "pt-PT", "zh-Hans", "zh-Hant",
    ]);
    expect(answer.selectedLocale).toBe("pt-BR");
  });

  it("answers a locale the Site may not offer with 400 and its name", async () => {
    updateLocales.mockRejectedValue(new PhiSiteLocaleRefusal('"xx": not a locale'));
    const response = await PATCH(new NextRequest("http://localhost/api/site/admin/locales", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "site-locales", defaultLocale: "en", availableLocales: ["en", "xx"] }),
    }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("xx");
  });
});
