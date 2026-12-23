import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), membership: vi.fn(), reset: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/guards/site-admin-api", () => ({ requireSiteAdminOnlyApiContext: mocks.guard }));
vi.mock("@/db/user-site-memberships", () => ({ getUserSiteMembership: mocks.membership }));
vi.mock("@/db/second-factor-reset.mts", () => ({ resetPhiSecondFactor: mocks.reset }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));

import { DELETE } from "./route";

const call = (query: string) =>
  DELETE(new NextRequest(`http://core.test/api/site/admin/users/second-factor${query}`, { method: "DELETE" }));

describe("resetting a user's second factor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.guard.mockResolvedValue({ context: { site: { id: 3, key: "s" }, session: { userId: 1 } }, error: null });
    mocks.membership.mockResolvedValue({ userId: 2 });
    mocks.reset.mockResolvedValue({ removedFactors: 11, endedSessions: 2 });
  });

  it("removes a member's factors on this Site", async () => {
    const response = await call("?userId=2");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ userId: 2, removedFactors: 11, endedSessions: 2 });
    expect(mocks.reset).toHaveBeenCalledWith({}, { userId: 2, siteId: 3 });
  });

  it("refuses the caller's own account, a stranger and an unreadable id", async () => {
    expect((await call("?userId=1")).status).toBe(403);
    mocks.membership.mockResolvedValue(null);
    expect((await call("?userId=9")).status).toBe(404);
    expect((await call("?userId=2x")).status).toBe(400);
    expect(mocks.reset).not.toHaveBeenCalled();
  });

  it("is the Site Admin's", async () => {
    mocks.guard.mockResolvedValue({ context: null, error: NextResponse.json({}, { status: 403 }) });
    expect((await call("?userId=2")).status).toBe(403);
    expect(mocks.reset).not.toHaveBeenCalled();
  });
});
