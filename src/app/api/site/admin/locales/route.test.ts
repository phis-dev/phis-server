import { describe, expect, it, vi } from "vitest";

const update = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/db/translations", () => ({ updateSiteTranslation: update }));
vi.mock("@/db/sites", () => ({
  getSiteRuntimeConfig: async () => ({
    defaultLocale: "en",
    availableLocales: [{ code: "en", label: "English" }, { code: "de", label: "German" }],
  }),
}));
vi.mock("@/lib/translation-locale-options", () => ({
  getConfiguredTranslationSupportedLocalesSync: () => ["en", "de"],
}));
vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteAdminOnlyApiContext: async () => ({
    context: { site: { id: 1, key: "site", sourceLocale: "en" } },
    error: null,
  }),
}));

import { NextRequest } from "next/server";

import { PATCH } from "./route";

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
