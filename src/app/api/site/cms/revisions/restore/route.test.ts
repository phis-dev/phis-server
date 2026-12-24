import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ roleFlags: 0, signedIn: true, revert: vi.fn() }));

vi.mock("@/lib/api-v1-site-request", () => ({
  requirePhisSiteRequest: async () => ({ site: { id: 1, key: "acme" }, error: null }),
}));
vi.mock("@/db/site-request-actor", () => ({
  getSiteRequestActorFromRequest: async () => (mocks.signedIn
    ? {
        session: { userId: 5 },
        siteRole: { enabled: true, roleClaims: [{ providerId: "@phis/server/core", flags: mocks.roleFlags }], groupClaims: [], levelClaims: [] },
      }
    : null),
}));
vi.mock("@/db/user-sessions", async (original) => ({ ...await original<typeof import("@/db/user-sessions")>(), touchSession: async () => {} }));
vi.mock("@/lib/site-transfer/area", () => ({ revertPhisSiteArea: mocks.revert }));
vi.mock("@/lib/log", async (original) => ({ ...await original<typeof import("@/lib/log")>(), logRuntimeEvent: () => undefined }));

import { PhiBaseRole } from "@/lib/constants/phi-base-roles";

import { POST } from "./route";

const { Admin, Maintainer, Builder, Author, Publisher, Supporter, Accountant, Staff } = PhiBaseRole;
const ROLES = { Admin, Maintainer, Builder, Author, Publisher, Supporter, Accountant, Staff, none: 0 };
const ALLOWED = ["Admin", "Maintainer", "Builder"];

const revert = (body: Record<string, unknown>) => POST(new NextRequest("http://core.test/api/site/cms/revisions/restore", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ kind: "revert", area: "public", revisionId: 12, ...body }),
}));

beforeEach(() => {
  mocks.signedIn = true;
  mocks.roleFlags = Admin;
  mocks.revert.mockReset().mockResolvedValue({ area: "public", published: false });
});

describe("taking an Area back", () => {
  it("is a Builder's, a Maintainer's and an Admin's", async () => {
    for (const [role, flags] of Object.entries(ROLES)) {
      mocks.roleFlags = flags;
      expect([role, (await revert({})).status]).toEqual([role, ALLOWED.includes(role) ? 200 : 403]);
    }
    expect(mocks.revert).toHaveBeenCalledTimes(ALLOWED.length);
    mocks.signedIn = false;
    expect((await revert({})).status).toBe(401);
  });

  it("acts on the key's Site as the member, unpublished, whatever the body names", async () => {
    await revert({ siteId: 99, siteKey: "other", publish: true });
    expect(mocks.revert).toHaveBeenCalledWith({ id: 1, key: "acme" }, "public", 12, false, { kind: "member", userId: 5 });
  });

  it("asks for the Area and the revision", async () => {
    expect((await revert({ area: 3 })).status).toBe(400);
    expect((await revert({ revisionId: "x" })).status).toBe(400);
    expect(mocks.revert).not.toHaveBeenCalled();
  });
});
