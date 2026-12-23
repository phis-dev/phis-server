import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({
  getPool: () => ({ query: mocks.query }),
  withTransaction: (body: (client: unknown) => unknown) => body({ query: mocks.query }),
}));

import { upsertSiteAuthPolicy } from "@/db/site-auth";

const policy = {
  registrationMode: "automatic" as const,
  existingAccountLinking: "verified-email-confirm" as const,
  allowPrivilegedAutoLink: false,
  passwordPolicy: { minLength: 10 },
  factorPolicy: { requirement: null, graceUntil: null, audienceFlags: 0 },
  recoveryPolicy: { recoveryCodes: true },
  sessionPolicy: { lifetimeDays: 14 },
  allowedCallbackOrigins: [],
};

beforeEach(() => {
  mocks.query.mockReset().mockResolvedValue({
    rows: [{ site_id: 1, config_version: 1, policy_revision: 4, config: { policy, methods: [], providers: [] } }],
  });
});

describe("the Site Auth policy revision", () => {
  it("stays where the change is nothing a session is judged by", async () => {
    const saved = await upsertSiteAuthPolicy({ siteId: 1, ...policy, registrationMode: "disabled" });
    expect(saved.revision).toBe(4);
  });

  it("moves with the factor policy", async () => {
    const saved = await upsertSiteAuthPolicy({
      siteId: 1,
      ...policy,
      factorPolicy: { requirement: "second-factor", graceUntil: null, audienceFlags: 1 },
    });
    expect(saved.revision).toBe(5);
  });
});
