import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/config", () => ({
  getPhisConfigSync: () => ({ operator: { sessionSecret: "test-operator-secret" } }),
}));

import { GET } from "./csrf";

function request(cookie?: string) {
  return new NextRequest("http://localhost/api/v1/auth/csrf", cookie ? { headers: { cookie } } : {});
}

describe("GET /auth/csrf", () => {
  it("answers the token the browser already holds and sets no new cookie", async () => {
    const response = await GET(request("phis_csrf=held-token"));
    expect(await response.json()).toEqual({ token: "held-token" });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("mints a token and sets it as the cookie where there is none", async () => {
    const response = await GET(request());
    const { token } = await response.json() as { token: string };
    expect(token).toMatch(/\S{20,}/);
    expect(response.cookies.get("phis_csrf")?.value).toBe(token);
  });

  it("mints again for an empty cookie", async () => {
    const response = await GET(request("phis_csrf="));
    const { token } = await response.json() as { token: string };
    expect(token).not.toBe("");
    expect(response.cookies.get("phis_csrf")?.value).toBe(token);
  });
});
