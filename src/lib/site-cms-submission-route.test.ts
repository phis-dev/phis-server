import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Who may do what with structure, submissions and texts (CONTENT.md, Rights). The guards run as they are;
 * only the signed-in actor is made up. The requests name nothing, so a route that lets a role in answers
 * for the missing address and writes nothing.
 */

const mocks = vi.hoisted(() => ({ actor: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/api-v1-site-request", () => ({
  requirePhisSiteRequest: async () => ({ site: { id: 1, key: "acme", sourceLocale: "en" }, error: null }),
}));
vi.mock("@/db/site-request-actor", () => ({ getSiteRequestActorFromRequest: mocks.actor }));
vi.mock("@/db/user-sessions", () => ({ touchSession: async () => undefined }));

import { POST as pagePublish } from "@/app/api/site/cms/page/publish/route";
import { POST as areaPublish } from "@/app/api/site/cms/area/publish/route";
import { POST as modulesPublish } from "@/app/api/site/cms/area/modules/publish/route";
import { POST as navigationPublish } from "@/app/api/site/cms/navigation/publish/route";
import { POST as themePublish } from "@/app/api/site/cms/theme/publish/route";
import * as pageSubmit from "@/app/api/site/cms/page/submit/route";
import * as areaSubmit from "@/app/api/site/cms/area/submit/route";
import * as modulesSubmit from "@/app/api/site/cms/area/modules/submit/route";
import * as navigationSubmit from "@/app/api/site/cms/navigation/submit/route";
import * as themeSubmit from "@/app/api/site/cms/theme/submit/route";
import { POST as pageCreate } from "@/app/api/site/cms/page/create/route";
import { POST as restore } from "@/app/api/site/cms/revisions/restore/route";
import {
  handleSiteCmsAreaModulesWrite,
  handleSiteCmsAreaWrite,
  handleSiteCmsPageDelete,
  handleSiteCmsPageWrite,
} from "@/lib/site-cms-write-route";
import { handleSiteCmsNavigationWrite } from "@/lib/site-cms-navigation-route";
import { handleSiteCmsThemeWrite } from "@/lib/site-cms-theme-route";

type Handler = (request: NextRequest) => Promise<Response>;

const ROLES = { builder: 1 << 1, publisher: 1 << 2, author: 1 << 3 } as const;
type Role = keyof typeof ROLES;

const STRUCTURE_WRITES: Record<string, Handler> = {
  "page save": handleSiteCmsPageWrite,
  "page create": pageCreate,
  "page discard": handleSiteCmsPageDelete,
  "area save": handleSiteCmsAreaWrite,
  "module save": handleSiteCmsAreaModulesWrite,
  "navigation save": handleSiteCmsNavigationWrite,
  "theme save": handleSiteCmsThemeWrite,
  restore,
};
const SUBMITS: Record<string, Handler> = {
  page: pageSubmit.POST,
  area: areaSubmit.POST,
  modules: modulesSubmit.POST,
  navigation: navigationSubmit.POST,
  theme: themeSubmit.POST,
};
const WITHDRAWALS: Record<string, Handler> = {
  page: pageSubmit.DELETE,
  area: areaSubmit.DELETE,
  modules: modulesSubmit.DELETE,
  navigation: navigationSubmit.DELETE,
  theme: themeSubmit.DELETE,
};
const PUBLISHES: Record<string, Handler> = {
  page: pagePublish,
  area: areaPublish,
  modules: modulesPublish,
  navigation: navigationPublish,
  theme: themePublish,
};

async function statusOf(handler: Handler, role: Role, method: string) {
  mocks.actor.mockResolvedValue({
    session: { userId: 5 },
    siteRole: {
      enabled: true,
      roleClaims: [{ providerId: "@phis/server/core", flags: ROLES[role] }],
      groupClaims: [],
      levelClaims: [],
    },
  });
  const request = new NextRequest("https://acme.test/api/site/cms/x", {
    method,
    headers: { "content-type": "application/json" },
    // A revision id that is none, so a route that lets the role in stops before the database.
    body: JSON.stringify({ revisionId: "x" }),
  });
  return (await handler(request)).status;
}

async function expectAccess(handlers: Record<string, Handler>, method: string, allowed: readonly Role[]) {
  for (const [name, handler] of Object.entries(handlers)) {
    for (const role of Object.keys(ROLES) as Role[]) {
      const status = await statusOf(handler, role, method);
      if (allowed.includes(role)) {
        expect(status, `${name} as ${role}`).toBe(400);
      } else {
        expect(status, `${name} as ${role}`).toBe(403);
      }
    }
  }
}

describe("who may act on structure and submissions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("leaves every structure write to the Builder, never to an Author", async () => {
    await expectAccess(STRUCTURE_WRITES, "POST", ["builder"]);
  });

  it("lets a Builder submit, and a Builder or Publisher withdraw", async () => {
    await expectAccess(SUBMITS, "POST", ["builder"]);
    await expectAccess(WITHDRAWALS, "DELETE", ["builder", "publisher"]);
  });

  it("leaves releasing to the Publisher", async () => {
    await expectAccess(PUBLISHES, "POST", ["publisher"]);
  });
});
