import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  siteWide: vi.fn(),
  membership: vi.fn(),
  userSpace: vi.fn(),
  ensureUserSpace: vi.fn(),
  setQuota: vi.fn(),
}));

vi.mock("@/db/media-spaces", () => ({
  ensureGroupMediaSpace: vi.fn(),
  ensureSiteMediaConfig: async () => ({}),
  ensureUserMediaSpace: mocks.ensureUserSpace,
  getGroupMediaSpace: vi.fn(),
  getMediaSpaceById: vi.fn(),
  getUserMediaSpace: mocks.userSpace,
  isPhiMediaSpaceKindEnabled: () => true,
  PhisMediaSpaceKind: { Site: 1, User: 2, Group: 3 },
  resolveMediaQuotaCeilingBytes: () => 100,
  setMediaSpaceQuotaBytes: mocks.setQuota,
}));
vi.mock("@/db/media-storage-settings", () => ({
  checkMediaSpaceStorageProfileChoice: vi.fn(),
  readSiteMediaStorageSettings: vi.fn(),
  setSiteMediaSpaceStorageProfile: vi.fn(),
}));
vi.mock("@/db/site-groups", () => ({ readEffectiveGroupMembershipFlags: vi.fn() }));
vi.mock("@/db/user-site-memberships", () => ({ getUserSiteMembership: mocks.membership }));
vi.mock("@/lib/authorization", () => ({
  canPhiViewerAccess: mocks.siteWide,
  PHI_ACCESS_SITE_MAINTENANCE: {},
}));
vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteAuthenticatedApiContext: async () => ({
    context: { site: { id: 1, key: "s" }, session: { userId: 3 }, siteRole: {} },
    error: null,
  }),
}));
vi.mock("@/lib/guards/site-media-api", () => ({ parseRequestedMediaSpace: () => ({ kind: "user", userId: 8 }) }));
vi.mock("@/lib/db", () => ({ getPool: vi.fn() }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/media-response", () => ({ serializeMediaSpace: () => ({}) }));
vi.mock("@/lib/media-storage-readiness", () => ({ checkPhisStorageProviderReadiness: vi.fn() }));

import { PATCH } from "./route";

const patch = (quotaBytes: number | null) => PATCH(
  new NextRequest("https://server.test/api/site/media/spaces/user:8", {
    method: "PATCH",
    body: JSON.stringify({ quotaBytes }),
  }),
  { params: Promise.resolve({ address: "user:8" }) },
);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.siteWide.mockReturnValue(true);
  mocks.userSpace.mockResolvedValue(null);
  mocks.membership.mockResolvedValue({ id: 1 });
  mocks.ensureUserSpace.mockResolvedValue({ id: 5, kind: 2 });
  mocks.setQuota.mockResolvedValue({ id: 5, kind: 2 });
});

describe("PATCH /api/site/media/spaces/user:<id>", () => {
  it("lets a Maintainer pass the ceiling", async () => {
    expect((await patch(200)).status).toBe(200);
    expect(mocks.setQuota).toHaveBeenCalledWith(1, 5, 200);
  });

  it("lets a Maintainer hand the Space back to the default", async () => {
    expect((await patch(null)).status).toBe(200);
    expect(mocks.setQuota).toHaveBeenCalledWith(1, 5, null);
  });

  it("answers 404 for somebody who is no member of the Site", async () => {
    mocks.membership.mockResolvedValue(null);
    expect((await patch(50)).status).toBe(404);
    expect(mocks.ensureUserSpace).not.toHaveBeenCalled();
  });
});
