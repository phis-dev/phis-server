import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ roleFlags: 0, importFile: vi.fn() }));

vi.mock("@/lib/api-v1-site-request", () => ({
  requirePhisSiteRequest: async () => ({ site: { id: 7, key: "acme", sourceLocale: "en" }, error: null }),
}));
vi.mock("@/db/site-request-actor", () => ({
  getSiteRequestActorFromRequest: async () => ({
    session: { userId: 3 },
    siteRole: { enabled: true, roleClaims: [{ providerId: "@phis/server/core", flags: mocks.roleFlags }], groupClaims: [], levelClaims: [] },
  }),
}));
vi.mock("@/db/user-sessions", async (original) => ({ ...await original<typeof import("@/db/user-sessions")>(), touchSession: async () => {} }));
vi.mock("@/db/sites", () => ({ getSiteRuntimeConfig: async () => ({ availableLocales: [{ code: "en" }, { code: "de" }] }) }));
vi.mock("@/db/translations", () => ({ PHI_SITE_TRANSLATION_BULK_LIMIT: 200 }));
vi.mock("@/db/translations-exchange.mts", async (original) => ({
  ...await original<typeof import("@/db/translations-exchange.mts")>(),
  importPhiTranslations: mocks.importFile,
}));
vi.mock("@/lib/db", async (original) => ({ ...await original<typeof import("@/lib/db")>(), getPool: () => ({}) }));
vi.mock("@/lib/log", async (original) => ({ ...await original<typeof import("@/lib/log")>(), logRuntimeEvent: () => undefined }));

import { PhiTranslationImportRefusal } from "@/db/translations-exchange.mts";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";

import { PATCH } from "./route";

const { Admin, Maintainer, Builder, Author, Publisher, Supporter, Accountant, Staff } = PhiBaseRole;
const ROLES = { Admin, Maintainer, Builder, Author, Publisher, Supporter, Accountant, Staff, none: 0 };
const ALLOWED = ["Admin", "Maintainer", "Publisher"];

const fileOf = (translations: Array<string | null>) => ({
  version: 1,
  store: "acme",
  locale: "de",
  exportedAt: "x",
  entries: translations.map((translation, index) => ({ hash: "a", ctx: "", msg: `m${index}`, translation })),
});

const exchange = (body: Record<string, unknown>) => PATCH(new NextRequest("http://core.test/api/site/editor/translations", {
  method: "PATCH",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ action: "exchange", file: fileOf(["x"]), ...body }),
}));

beforeEach(() => {
  mocks.roleFlags = Publisher;
  mocks.importFile.mockReset().mockResolvedValue({ locale: "de", dryRun: false, counts: {} });
});

describe("a translator's file over HTTP", () => {
  it("is a Publisher's, a Maintainer's and an Admin's", async () => {
    for (const [role, flags] of Object.entries(ROLES)) {
      mocks.roleFlags = flags;
      expect([role, (await exchange({})).status]).toEqual([role, ALLOWED.includes(role) ? 200 : 403]);
    }
    expect(mocks.importFile).toHaveBeenCalledTimes(ALLOWED.length);
  });

  it("goes into the key's Site, whatever the body names", async () => {
    await exchange({ siteKey: "other", siteId: 99 });
    expect(mocks.importFile.mock.calls[0]?.[2]).toEqual({ siteKey: "acme", add: false, overwrite: false, replaceSource: false, dryRun: false });
  });

  it("holds at most 200 translated entries; untranslated ones are not counted", async () => {
    const full = Array.from({ length: 200 }, () => "x");
    expect((await exchange({ file: fileOf([...full, null, null]) })).status).toBe(200);
    const response = await exchange({ file: fileOf([...full, "x"]) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "file holds at most 200 translated entries per call." });
    expect(mocks.importFile).toHaveBeenCalledTimes(1);
  });

  it("answers 400 for what is no file or no boolean, 409 for a file refused as a whole", async () => {
    expect((await exchange({ file: {} })).status).toBe(400);
    expect((await exchange({ overwrite: "yes" })).status).toBe(400);
    expect(mocks.importFile).not.toHaveBeenCalled();
    mocks.importFile.mockRejectedValueOnce(new PhiTranslationImportRefusal("another store"));
    expect((await exchange({})).status).toBe(409);
  });
});
