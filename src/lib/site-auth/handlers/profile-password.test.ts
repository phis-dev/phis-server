import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { resetRateLimitsForTest } from "@/lib/rate-limit";

const mocks = vi.hoisted(() => ({ verify: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/config", () => ({ getPhisConfigSync: () => ({}) }));
vi.mock("@/lib/site-auth/authenticated-site-user", () => ({
  requireAuthenticatedSiteUser: async () => ({
    ok: true,
    site: { id: 1, key: "acme" },
    session: { id: "s" },
    user: { id: 5, passwordHash: "h", emailNormalized: "a@acme.test" },
  }),
}));
vi.mock("@/lib/password", () => ({ verifyPasswordHash: mocks.verify, hashPassword: vi.fn() }));
vi.mock("@/db/user-accounts", () => ({ updateUserAccountPasswordHash: vi.fn() }));
vi.mock("@/db/user-sessions", () => ({ revokeUserSessions: vi.fn() }));

import { PATCH } from "./profile-password";

const request = () => new NextRequest("https://acme.test/api/v1/auth/profile/password", {
  method: "PATCH",
  body: JSON.stringify({ currentPassword: "guess", newPassword: "long-enough-1", confirmPassword: "long-enough-1" }),
});

beforeEach(() => {
  resetRateLimitsForTest();
  mocks.verify.mockReset().mockResolvedValue(false);
});

describe("password change", () => {
  it("takes ten guesses at the current password a minute", async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await PATCH(request())).status).toBe(401);
    }
    expect((await PATCH(request())).status).toBe(429);
    expect(mocks.verify).toHaveBeenCalledTimes(10);
  });
});
