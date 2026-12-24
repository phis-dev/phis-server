import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ roleFlags: 0, readPackages: vi.fn(async (_db: unknown, _siteId: number) => null) }));

vi.mock("@/lib/api-v1-site-request", () => ({
  requirePhisSiteRequest: async () => ({ site: { id: 1, key: "acme", sourceLocale: "en", defaultLocale: "en" }, error: null }),
}));
vi.mock("@/db/site-request-actor", () => ({
  getSiteRequestActorFromRequest: async () => ({
    session: { userId: 5 },
    siteRole: { enabled: true, roleClaims: [{ providerId: "@phis/server/core", flags: mocks.roleFlags }], groupClaims: [], levelClaims: [] },
  }),
}));
vi.mock("@/db/user-sessions", async (original) => ({ ...await original<typeof import("@/db/user-sessions")>(), touchSession: async () => {} }));
// No host has reported a build: a caller the route lets in is answered 409 `no_build_report`, before the database.
vi.mock("@/db/site-builds.mts", () => ({ readPhisRunningSitePackages: mocks.readPackages }));
vi.mock("@/lib/db", async (original) => ({ ...await original<typeof import("@/lib/db")>(), getPool: () => ({}) }));
vi.mock("@/lib/log", async (original) => ({ ...await original<typeof import("@/lib/log")>(), logRuntimeEvent: () => undefined }));

import {
  buildPhisModulePackages,
  PHIS_SITE_IMPORT_PART_ROUTES,
  PHIS_SITE_TRANSFER_PARTS,
  type PhisSiteTransferPart,
} from "@phis/contracts/site-transfer";

import { PhiBaseRole } from "@/lib/constants/phi-base-roles";

import { POST as exportRoute } from "../export/route";
import { POST as publishRoute } from "./publish/route";
import { POST as draftRoute } from "./route";
import { POST as settingsRoute } from "./settings/route";
import { POST as translationsRoute } from "./translations/route";

const PARTS: Record<PhisSiteTransferPart, unknown> = {
  settings: { version: 1, name: "Acme", supportEmail: "a@acme.test", timeZone: "UTC", defaultLocale: "en", availableLocales: ["en"] },
  theme: { version: 1, themes: {}, live: null },
  modules: { version: 1, areas: {} },
  structure: { version: 2, areas: {}, contents: [] },
  pages: { version: 2, pages: [], contents: [] },
  navigation: { version: 1, menus: {} },
  translations: { version: 1, entries: [] },
};

const fileWith = (part: PhisSiteTransferPart) => ({
  format: "phis-site-transfer",
  version: 2,
  origin: `sha256:${"0".repeat(64)}`,
  sourceLocale: "en",
  modulePackages: buildPhisModulePackages([]),
  references: { assets: {}, pages: {} },
  parts: { [part]: PARTS[part] },
});

const request = (body: unknown) => new NextRequest("http://core.test/api/site/cms/import", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const importBody = (part: PhisSiteTransferPart) => ({ file: fileWith(part), dryRun: true, force: false, ignoreModuleFingerprint: false });

const { Admin, Maintainer, Builder, Author, Publisher, Supporter, Accountant, Staff } = PhiBaseRole;
const ROLES = { Admin, Maintainer, Builder, Author, Publisher, Supporter, Accountant, Staff, "Builder and Publisher": Builder | Publisher, none: 0 };

const ROUTES = [
  { name: "export", post: exportRoute, body: {}, allowed: ["Admin", "Maintainer", "Builder", "Author", "Publisher", "Builder and Publisher"] },
  { name: "import", post: draftRoute, body: importBody("theme"), allowed: ["Admin", "Maintainer", "Builder", "Builder and Publisher"] },
  { name: "import/publish", post: publishRoute, body: importBody("theme"), allowed: ["Admin", "Maintainer", "Builder and Publisher"] },
  { name: "import/translations", post: translationsRoute, body: importBody("translations"), allowed: ["Admin", "Maintainer", "Publisher", "Builder and Publisher"] },
  { name: "import/settings", post: settingsRoute, body: importBody("settings"), allowed: ["Admin"] },
];

describe("who may export and import", () => {
  it.each(ROUTES)("$name lets in the roles it names and no other", async ({ post, body, allowed }) => {
    for (const [role, flags] of Object.entries(ROLES)) {
      mocks.roleFlags = flags;
      const status = (await post(request(body))).status;
      expect([role, status]).toEqual([role, allowed.includes(role) ? 409 : 403]);
    }
  });
});

describe("a part sent to the wrong route", () => {
  it.each([
    { name: "import", post: draftRoute, route: "/api/site/cms/import" },
    { name: "import/publish", post: publishRoute, route: "/api/site/cms/import" },
    { name: "import/translations", post: translationsRoute, route: "/api/site/cms/import/translations" },
    { name: "import/settings", post: settingsRoute, route: "/api/site/cms/import/settings" },
  ])("is 400 at $name, whether named or only held by the file", async ({ post, route }) => {
    mocks.roleFlags = Admin;
    for (const part of PHIS_SITE_TRANSFER_PARTS) {
      const own = PHIS_SITE_IMPORT_PART_ROUTES[part] === route;
      for (const body of [importBody(part), { ...importBody(part), parts: [part] }]) {
        const response = await post(request(body));
        expect([part, response.status]).toEqual([part, own ? 409 : 400]);
        if (!own) expect((await response.json() as { error: string }).error).toContain(PHIS_SITE_IMPORT_PART_ROUTES[part]);
      }
    }
  });
});

describe("which Site a member's export and import act on", () => {
  it.each(ROUTES)("$name acts on the key's Site, whatever the body names", async ({ post, body }) => {
    mocks.roleFlags = Admin;
    mocks.readPackages.mockClear();
    await post(request({ ...body, siteId: 99, siteKey: "other" }));
    expect(mocks.readPackages.mock.calls.map((call) => call[1])).toEqual([1]);
  });
});

describe("how much a member's export and import read", () => {
  it.each(ROUTES)("$name refuses a body past its limit with 413", async ({ name, post }) => {
    mocks.roleFlags = Admin;
    const response = await post(new NextRequest("http://core.test/api/site/cms/import", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(33 * 1024 * 1024) },
      body: "{}",
    }));
    expect([name, response.status]).toEqual([name, 413]);
  });
});
