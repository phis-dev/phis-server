import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  identityUser: vi.fn(),
  link: vi.fn(),
  userByEmail: vi.fn(),
  userById: vi.fn(),
  ensure: vi.fn(),
  membership: vi.fn(),
  holdsRole: vi.fn(),
  client: {},
}));

vi.mock("server-only", () => ({}));
vi.mock("@/db/site-auth", () => ({
  readSiteAuthSettings: mocks.settings,
  getUserIdByExternalIdentity: mocks.identityUser,
  linkExternalIdentity: mocks.link,
}));
vi.mock("@/db/user-accounts", () => ({
  getUserAccountByEmail: mocks.userByEmail,
  getUserAccountById: mocks.userById,
  ensureUserAccountWithDb: mocks.ensure,
}));
vi.mock("@/db/user-site-memberships", () => ({
  getUserSiteMembership: mocks.membership,
  upsertUserSiteMembership: vi.fn(),
  userHoldsCoreRoleOnAnySite: mocks.holdsRole,
}));
vi.mock("@/lib/db", () => ({ withTransaction: (body: (client: unknown) => unknown) => body(mocks.client) }));
vi.mock("@/lib/addons/user-events", () => ({ schedulePhisUserEventDelivery: vi.fn() }));

import { resolveExternalLogin } from "./external-login";

const identity = {
  issuer: "https://accounts.google.com",
  subject: "subject",
  providerKey: "google",
  email: "user@example.test",
  emailVerified: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.mockResolvedValue({
    policy: {
      registrationMode: "automatic",
      existingAccountLinking: "verified-email-auto",
      allowPrivilegedAutoLink: false,
    },
    methods: [],
  });
  mocks.identityUser.mockResolvedValue(null);
  mocks.userByEmail.mockResolvedValue(null);
  mocks.userById.mockResolvedValue({ id: 3, flags: 0 });
  mocks.membership.mockResolvedValue(null);
  mocks.holdsRole.mockResolvedValue(false);
});

describe("resolveExternalLogin", () => {
  it("asks for confirmation for an account that is Admin on another Site", async () => {
    mocks.userByEmail.mockResolvedValue({ id: 3 });
    mocks.holdsRole.mockResolvedValue(true);
    expect(await resolveExternalLogin({ siteId: 2, identity, trustedForAutoLink: true }))
      .toEqual({ ok: false, code: "link_required", userId: 3 });
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it("creates the account and links the identity in one transaction", async () => {
    mocks.ensure.mockResolvedValue({ id: 9, registered: [] });
    expect(await resolveExternalLogin({ siteId: 2, identity, trustedForAutoLink: true }))
      .toMatchObject({ ok: true, userId: 9, created: true });
    expect(mocks.ensure).toHaveBeenCalledWith(mocks.client, expect.objectContaining({ email: identity.email }));
    expect(mocks.link).toHaveBeenCalledWith(expect.objectContaining({ userId: 9 }), mocks.client);
  });
});
