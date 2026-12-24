import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ reevaluate: vi.fn(), query: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getPool: () => ({ query: mocks.query }) }));
vi.mock("@/lib/site-auth/assurance", () => ({ reevaluateCompleteSession: mocks.reevaluate }));

import { acceptSession, getSessionPreferredLocale, mapSessionRow } from "./user-sessions";
import { SESSION_COOKIE_NAME, sha256Bytes } from "@/lib/auth";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";

const sessionId = "11111111-1111-4111-8111-111111111111";
const secret = "a".repeat(64);

const row = (factorGraceUntil: string | null) => ({
  id: sessionId,
  user_id: 3,
  site_id: 1,
  session_secret_hash: sha256Bytes(secret),
  authenticated_at: new Date(),
  assurance_level: 1,
  auth_state: PHI_AUTH_SESSION_STATES.complete,
  auth_policy_revision: 0,
  auth_method_keys: ["password"],
  next_path: "/",
  expires_at: new Date(Date.now() + 60_000),
  last_seen_at: new Date(),
  created_at: new Date(),
  revoked_at: null,
  ip_address: null,
  user_agent: null,
  current_policy_revision: 4,
  factor_policy: {
    rules: factorGraceUntil === null
      ? []
      : [{ audienceFlags: 3, requirement: "second-factor", interim: null, graceUntil: factorGraceUntil }],
  },
});

const accept = (graceUntil: string | null) =>
  acceptSession(mapSessionRow(row(graceUntil)), { sessionId, sessionSecret: secret }, 1, {});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.reevaluate.mockResolvedValue(PHI_AUTH_SESSION_STATES.complete);
});

describe("a session older than the factor policy", () => {
  it("is not looked at again while the deadline is ahead", async () => {
    expect(await accept(new Date(Date.now() + 60_000).toISOString())).not.toBeNull();
    expect(mocks.reevaluate).not.toHaveBeenCalled();
  });

  it("is looked at again without a deadline, or after it", async () => {
    await accept(null);
    await accept(new Date(Date.now() - 60_000).toISOString());
    expect(mocks.reevaluate).toHaveBeenCalledTimes(2);
  });
});

describe("getSessionPreferredLocale", () => {
  it("answers the account language from one statement, and only for a session that counts", async () => {
    mocks.query.mockResolvedValue({ rows: [{ ...row(null), preferred_locale: "de" }] });
    const request = (value: string) => ({
      cookies: { get: (name: string) => (name === SESSION_COOKIE_NAME ? { value } : undefined) },
    }) as never;
    expect(await getSessionPreferredLocale(request(`${sessionId}.${secret}`), 1)).toBe("de");
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(await getSessionPreferredLocale(request(`${sessionId}.${"b".repeat(64)}`), 1)).toBeNull();
  });
});
