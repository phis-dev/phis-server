import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), site: vi.fn(), csrf: vi.fn(), session: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: mocks.guard }));
vi.mock("@/lib/site-context", () => ({ requireSiteFromExplicitKeyRequest: mocks.site }));
vi.mock("@/lib/auth", () => ({ verifyCsrfRequest: mocks.csrf }));
vi.mock("@/db/user-sessions", () => ({ getSessionFromRequest: mocks.session }));

import { requirePhisAuthRequest, requirePhisAuthSession } from "./auth-request";

const site = { id: 4, key: "example" };
const request = (method: string) => new NextRequest("http://core.test/api/v1/auth/x", { method });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.guard.mockResolvedValue(null);
  mocks.site.mockResolvedValue({ site, error: null });
  mocks.csrf.mockReturnValue(false);
});

describe("how an auth route starts", () => {
  it("answers the guard's refusal before it looks for a Site", async () => {
    const refusal = NextResponse.json({ error: "Forbidden." }, { status: 403 });
    mocks.guard.mockResolvedValue(refusal);
    expect((await requirePhisAuthRequest(request("POST"))).error).toBe(refusal);
    expect(mocks.guard).toHaveBeenCalledWith(expect.anything(), { token: "site" });
    expect(mocks.site).not.toHaveBeenCalled();
  });

  it("refuses a write without the CSRF token before it reads a session, and lets a read pass", async () => {
    const refused = await requirePhisAuthSession(request("DELETE"));
    expect(refused.error?.status).toBe(403);
    expect(await refused.error?.json()).toEqual({ error: "Invalid CSRF token." });
    expect(mocks.session).not.toHaveBeenCalled();
    expect((await requirePhisAuthRequest(request("GET"))).site).toBe(site);
  });

  it("refuses a request without a session, and passes the session options on", async () => {
    mocks.csrf.mockReturnValue(true);
    mocks.session.mockResolvedValue(null);
    const refused = await requirePhisAuthSession(request("POST"), { allowIncomplete: true });
    expect(refused.error?.status).toBe(401);
    expect(await refused.error?.json()).toEqual({ error: "Authentication required." });
    expect(mocks.session).toHaveBeenCalledWith(expect.anything(), 4, { allowIncomplete: true });
  });
});
