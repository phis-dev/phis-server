import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ensure: vi.fn(),
  profile: vi.fn(),
  consume: vi.fn(),
  release: vi.fn(),
  committed: vi.fn(),
  client: {},
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: () => null }));
vi.mock("@/lib/site-context", () => ({ requireSiteFromRequest: async () => ({ id: 7, key: "site" }) }));
vi.mock("@/db/registration-intents", () => ({
  claimRegistrationIntent: async () => true,
  consumeRegistrationIntent: mocks.consume,
  releaseRegistrationIntentClaim: mocks.release,
  markRegistrationIntentExpired: vi.fn(),
  getRegistrationIntentByVerificationToken: async () => ({
    id: 4, status: 0, userId: null, email: "a@example.test", firstName: "Paula", lastName: "Person",
    passwordCiphertext: Buffer.from("c"), passwordIv: Buffer.from("i"), passwordAuthTag: Buffer.from("t"),
    verificationTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  }),
  REGISTRATION_INTENT_STATUS_CONSUMED: 4,
  REGISTRATION_INTENT_STATUS_PENDING: 0,
  REGISTRATION_INTENT_STATUS_VERIFIED: 1,
}));
vi.mock("@/db/customer-numbers.mts", () => ({ readPhisCustomerNumber: async () => null }));
vi.mock("@/db/user-accounts", () => ({
  ensureUserAccountWithDb: mocks.ensure,
  getUserAccountById: vi.fn(),
  getUserAccountByEmail: vi.fn(),
  updateUserAccountProfileFields: vi.fn(),
}));
vi.mock("@/db/user-profiles", () => ({ getUserProfileByUserId: async () => null, upsertUserProfile: mocks.profile }));
vi.mock("@/lib/addons/user-events", () => ({ schedulePhisUserEventDelivery: vi.fn() }));
vi.mock("@/lib/db", () => ({
  getPool: () => ({}),
  withTransaction: async (body: (client: unknown) => Promise<unknown>) => {
    const result = await body(mocks.client);
    mocks.committed();
    return result;
  },
}));
vi.mock("@/lib/notifications/enqueue", () => ({ notifyPhiPerson: vi.fn() }));
vi.mock("@/lib/form-config", () => ({ getSiteMailConfig: async () => ({}) }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn() }));
vi.mock("@/lib/password", () => ({ hashPassword: async () => "hash" }));
vi.mock("@/lib/registration-secret", () => ({ decryptRegistrationPassword: () => "long-enough-1" }));

import { POST } from "./route";

const request = () => new Request("https://server.test/api/v1/forms/register/confirm", {
  method: "POST",
  body: JSON.stringify({ token: "a".repeat(64) }),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ensure.mockResolvedValue({ id: 9, registered: [] });
});

describe("registration confirm", () => {
  it("writes account, profile and the spent intent in one transaction", async () => {
    expect((await POST(request())).status).toBe(200);
    expect(mocks.ensure).toHaveBeenCalledWith(mocks.client, expect.objectContaining({ passwordHash: "hash" }));
    expect(mocks.profile).toHaveBeenCalledWith(expect.objectContaining({ userId: 9 }), mocks.client);
    expect(mocks.consume).toHaveBeenCalledWith(4, 9, mocks.client);
  });

  it("commits nothing when the profile fails, and frees the link again", async () => {
    mocks.profile.mockRejectedValueOnce(new Error("db down"));
    await expect(POST(request())).rejects.toThrow("db down");
    expect(mocks.committed).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledWith(4);
  });
});
