import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  guard: vi.fn(),
  maintainerGuard: vi.fn(),
  history: vi.fn(),
  getByEmail: vi.fn(),
  getById: vi.fn(),
  ensureAccount: vi.fn(),
  updateProfileFields: vi.fn(),
  updatePasswordHash: vi.fn(),
  updateFlags: vi.fn(),
  removePerson: vi.fn(),
  getProfile: vi.fn(),
  upsertProfile: vi.fn(),
  getMembership: vi.fn(),
  upsertMembership: vi.fn(),
  createResetToken: vi.fn(),
  notify: vi.fn(),
  revokeSessions: vi.fn(),
  available: vi.fn(),
  installed: vi.fn(),
  save: vi.fn(),
  teamRoles: vi.fn(),
  ladderRows: vi.fn(),
  customerNumber: vi.fn(),
}));

vi.mock("@/lib/guards/site-admin-api", () => ({
  requireSiteAdminOnlyApiContext: mocks.guard,
  requireSiteMaintainerApiContext: mocks.maintainerGuard,
}));
vi.mock("@/db/user-accounts", () => ({
  ensureUserAccount: mocks.ensureAccount,
  getUserAccountByEmail: mocks.getByEmail,
  getUserAccountById: mocks.getById,
  updateUserAccountFlags: mocks.updateFlags,
  updateUserAccountPasswordHash: mocks.updatePasswordHash,
  updateUserAccountProfileFields: mocks.updateProfileFields,
}));
vi.mock("@/lib/account-deletion", () => {
  class PhisAccountDeletionRefused extends Error {
    constructor(readonly code: string) { super(`refused: ${code}`); }
  }
  return { PhisAccountDeletionRefused, removePhisPerson: mocks.removePerson };
});
vi.mock("@/db/ladder-grants.mts", () => ({
  readPhiTeamCoreRoleRows: mocks.teamRoles,
  readPhiLadderStandingRows: mocks.ladderRows,
}));
vi.mock("@/db/user-admin-save", () => ({ saveSiteUser: mocks.save }));
vi.mock("@/db/customer-numbers.mts", () => ({ readPhisCustomerNumber: mocks.customerNumber }));
vi.mock("@/lib/addons/capability-snapshot", () => ({ readAvailablePhisProviderIds: mocks.available }));
vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: mocks.installed }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/db/user-admin", () => ({ listAdminUsersForSite: vi.fn(), setAdminUserEnabled: vi.fn() }));
vi.mock("@/db/user-password-reset-tokens", () => ({
  createUserPasswordResetToken: mocks.createResetToken,
}));
vi.mock("@/db/user-profiles", () => ({
  getUserProfileByUserId: mocks.getProfile,
  upsertUserProfile: mocks.upsertProfile,
}));
vi.mock("@/db/user-site-memberships", () => ({
  getUserSiteMembership: mocks.getMembership,
  upsertUserSiteMembership: mocks.upsertMembership,
}));
vi.mock("@/db/user-sessions", () => ({
  listUserSessionsForSite: mocks.history,
  revokeUserSessionsForSite: mocks.revokeSessions,
}));
vi.mock("@/lib/email", () => ({ buildPasswordResetUrlForLocale: () => "https://site.test/reset" }));
vi.mock("@/lib/form-config", () => ({ getSiteMailConfig: async () => ({ publicBaseUrl: null }) }));
vi.mock("@/lib/notifications/enqueue", () => ({ notifyPhiPerson: mocks.notify }));
vi.mock("@/lib/log", () => ({
  logRuntimeEvent: vi.fn(),
  normalizeLogThrowable: (error: unknown) => error,
}));
vi.mock("@/lib/password", () => ({ hashPassword: async () => "hash" }));

import { listAdminUsersForSite } from "@/db/user-admin";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";
import { canPhiViewerAccess, PHI_ACCESS_SITE_MAINTENANCE, PHI_CORE_ROLE_PROVIDER_ID } from "@/lib/authorization";

import { DELETE, GET, POST, PUT } from "./route";

const SITE = { id: 7, key: "example", defaultLocale: "en" };

function request(method: string, body?: unknown, query = "") {
  return new NextRequest(`https://server.test/api/site/admin/users${query}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function account(siteIds: number[]) {
  return {
    id: 41,
    emailNormalized: "person@example.test",
    passwordHash: "their-hash",
    preferredLocale: null,
    siteIds,
    flags: 0,
  };
}

const RECORD = {
  userId: 41,
  email: "person@example.test",
  firstName: "Paula",
  lastName: "Person",
  companyName: null,
  roles: ["author"],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.guard.mockResolvedValue({ context: { site: SITE, session: { userId: 3 } }, error: null });
  mocks.maintainerGuard.mockResolvedValue({ context: { site: SITE, session: { userId: 3 } }, error: null });
  mocks.getProfile.mockResolvedValue({
    userId: 41, firstName: "Paula", lastName: "Person", companyName: null,
  });
  mocks.getMembership.mockResolvedValue({ coreRoleFlags: 0, enabled: true });
  mocks.createResetToken.mockResolvedValue({ token: "token" });
  mocks.notify.mockResolvedValue("1");
  mocks.save.mockResolvedValue({ saved: true });
  mocks.available.mockResolvedValue(new Set());
  mocks.installed.mockReturnValue({});
  mocks.teamRoles.mockResolvedValue([]);
  mocks.ladderRows.mockResolvedValue([]);
  mocks.customerNumber.mockResolvedValue("EXA-2600041");
});

describe("POST /api/site/admin/users", () => {
  it("adds an account of another Site as a member and leaves the account as it is", async () => {
    mocks.getByEmail.mockResolvedValue(account([2]));
    const response = await POST(request("POST", { ...RECORD, firstName: "Other", lastName: "Name" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ userId: 41, linkedExistingAccount: true });
    expect(mocks.upsertMembership).toHaveBeenCalledWith(expect.objectContaining({ userId: 41, siteId: 7 }));
    // Neither the password, the flags, nor the profile the other Site's person keeps.
    expect(mocks.ensureAccount).not.toHaveBeenCalled();
    expect(mocks.upsertProfile).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("creates an account nobody has and sends the first reset link", async () => {
    mocks.getByEmail.mockResolvedValue(null);
    mocks.ensureAccount.mockResolvedValue({ id: 50, emailNormalized: "new@example.test" });
    const response = await POST(request("POST", { ...RECORD, email: "new@example.test" }));

    expect(response.status).toBe(200);
    expect(mocks.ensureAccount).toHaveBeenCalledWith(expect.objectContaining({ reuseExisting: false }));
    expect(mocks.notify).toHaveBeenCalledTimes(1);
  });

  it("refuses Admin together with another Core role before anything is written", async () => {
    mocks.getByEmail.mockResolvedValue(null);
    const response = await POST(request("POST", { ...RECORD, email: "new@example.test", roles: ["admin", "builder"] }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "admin_exclusive" });
    expect(mocks.ensureAccount).not.toHaveBeenCalled();
    expect(mocks.upsertMembership).not.toHaveBeenCalled();
  });

  it("answers 409 when the address was registered between the lookup and the write", async () => {
    mocks.getByEmail.mockResolvedValue(null);
    mocks.ensureAccount.mockRejectedValue(new Error("ACCOUNT_EXISTS"));
    const response = await POST(request("POST", { ...RECORD, email: "new@example.test" }));
    expect(response.status).toBe(409);
  });
});

describe("PUT /api/site/admin/users", () => {
  it("refuses a new address for an account other Sites share", async () => {
    mocks.getById.mockResolvedValue(account([2, 7]));
    mocks.getByEmail.mockResolvedValue(null);
    const response = await PUT(request("PUT", { ...RECORD, email: "attacker@example.test" }));

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "account_shared" });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("lets a member token neither move an address nor mail a password link, and keeps the rest", async () => {
    mocks.guard.mockResolvedValue({
      context: { site: SITE, session: { userId: 3 }, token: { id: "t", scopeFlags: 16 } }, error: null,
    });
    mocks.getById.mockResolvedValue(account([7]));
    mocks.getByEmail.mockResolvedValue(account([7]));
    for (const body of [{ ...RECORD, email: "attacker@example.test" }, { ...RECORD, changePassword: true }]) {
      const response = await PUT(request("PUT", body));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "member_token_account_access" });
    }
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
    // The record as it is, the address unchanged, with a new name and role.
    expect((await PUT(request("PUT", { ...RECORD, lastName: "Renamed" }))).status).toBe(200);
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it("refuses a password reset and a new name for a shared account", async () => {
    mocks.getById.mockResolvedValue(account([2, 7]));
    mocks.getByEmail.mockResolvedValue(account([2, 7]));
    expect((await PUT(request("PUT", { ...RECORD, changePassword: true }))).status).toBe(409);
    expect((await PUT(request("PUT", { ...RECORD, lastName: "Renamed" }))).status).toBe(409);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("signs out the person it tells to change their password", async () => {
    mocks.getById.mockResolvedValue(account([7]));
    mocks.getByEmail.mockResolvedValue(account([7]));
    const response = await PUT(request("PUT", { ...RECORD, changePassword: true }));

    expect(response.status).toBe(200);
    // The reset and the sessions it ends are written by the one transaction `saveSiteUser` is.
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ passwordReset: { newPasswordHash: null } }));
  });

  it("still changes the roles of a shared account, which belong to this Site", async () => {
    mocks.getById.mockResolvedValue(account([2, 7]));
    mocks.getByEmail.mockResolvedValue(account([2, 7]));
    const response = await PUT(request("PUT", RECORD));

    expect(response.status).toBe(200);
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ userId: 41, siteId: 7, account: null, coreRoleFlags: expect.any(Number) }));
  });

  it("keeps the roles of a save that does not mention them", async () => {
    mocks.getById.mockResolvedValue(account([7]));
    mocks.getByEmail.mockResolvedValue(null);
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: 8, enabled: true });
    const { roles: _roles, ...withoutRoles } = RECORD;
    void _roles;
    const response = await PUT(request("PUT", withoutRoles));

    expect(response.status).toBe(200);
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ coreRoleFlags: 8 }));
  });

  it("edits address and name of an account that belongs to this Site alone", async () => {
    mocks.getById.mockResolvedValue(account([7]));
    mocks.getByEmail.mockResolvedValue(null);
    const response = await PUT(request("PUT", { ...RECORD, email: "moved@example.test" }));

    expect(response.status).toBe(200);
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({
      account: expect.objectContaining({ newEmail: "moved@example.test", firstName: "Paula" }),
    }));
  });
});

describe("PUT /api/site/admin/users and the 0.12 role model", () => {
  beforeEach(() => {
    mocks.getById.mockResolvedValue(account([7]));
    mocks.getByEmail.mockResolvedValue(null);
  });

  it("stores Staff only where it stands alone: any other Core role gives it, so the bit goes when one is saved", async () => {
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: PhiBaseRole.Staff | PhiBaseRole.Author, enabled: true });
    await PUT(request("PUT", { ...RECORD, roles: ["supporter"] }));
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ coreRoleFlags: PhiBaseRole.Supporter }));
    await PUT(request("PUT", { ...RECORD, roles: ["supporter"], staff: false }));
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ coreRoleFlags: PhiBaseRole.Supporter }));
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: 0, enabled: true });
    await PUT(request("PUT", { ...RECORD, roles: ["staff", "accountant"] }));
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ coreRoleFlags: PhiBaseRole.Accountant }));
    await PUT(request("PUT", { ...RECORD, roles: ["staff"] }));
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ coreRoleFlags: PhiBaseRole.Staff }));
    await PUT(request("PUT", { ...RECORD, roles: [], staff: true }));
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ coreRoleFlags: PhiBaseRole.Staff }));
  });

  it("refuses Admin together with any other Core role, and lets Admin alone and other combinations through", async () => {
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: 0, enabled: true });
    for (const roles of [["admin", "author"], ["admin", "staff"], ["admin", "maintainer", "supporter"]]) {
      mocks.save.mockClear();
      const response = await PUT(request("PUT", { ...RECORD, roles }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "admin_exclusive" });
      expect(mocks.save).not.toHaveBeenCalled();
    }
    // Staff kept from the stored row counts as another role too: never trimmed silently.
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: PhiBaseRole.Staff, enabled: true });
    expect((await PUT(request("PUT", { ...RECORD, roles: ["admin"] }))).status).toBe(400);
    expect((await PUT(request("PUT", { ...RECORD, roles: ["admin"], staff: false }))).status).toBe(200);
    expect(mocks.save).toHaveBeenLastCalledWith(expect.objectContaining({ coreRoleFlags: PhiBaseRole.Admin }));
    expect((await PUT(request("PUT", { ...RECORD, roles: ["author", "publisher"] }))).status).toBe(200);
  });

  it("refuses addonRoles, which are granted through /api/site/grants now", async () => {
    const response = await PUT(request("PUT", { ...RECORD, addonRoles: ["@acme/shop:manager"] }));
    expect(response.status).toBe(400);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("answers the saved person's standing with its origins", async () => {
    mocks.teamRoles.mockResolvedValue([{ group_id: 5, group_name: "Accounting", team_level: 1, role_flags: PhiBaseRole.Accountant }]);
    const body = await (await PUT(request("PUT", RECORD))).json();
    expect(body.effectiveCoreRoleFlags).toBe(PhiBaseRole.Author | PhiBaseRole.Accountant);
    expect(body.standing.coreRoles.origins).toEqual([
      { origin: { kind: "personal" }, flags: PhiBaseRole.Author },
      { origin: { kind: "team", groupId: 5, groupName: "Accounting", teamLevel: 1 }, flags: PhiBaseRole.Accountant },
    ]);
  });

  it("answers 409 when the address was taken between the check and the write", async () => {
    mocks.save.mockRejectedValueOnce(new Error("EMAIL_TAKEN"));
    expect((await PUT(request("PUT", RECORD))).status).toBe(409);
  });
});

describe("PATCH /api/site/admin/users { staff }", () => {
  it("lets a Maintainer make an existing account Staff, never their own", async () => {
    const { PATCH } = await import("./route");
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: 0, enabled: true });
    const response = await PATCH(request("PATCH", { userId: 41, staff: true }));
    expect(response.status).toBe(200);
    expect(mocks.maintainerGuard).toHaveBeenCalled();
    expect(mocks.upsertMembership).toHaveBeenCalledWith({ userId: 41, siteId: 7, coreRoleFlags: PhiBaseRole.Staff });
    expect((await PATCH(request("PATCH", { userId: 3, staff: true }))).status).toBe(403);
  });

  it("refuses Staff on an Admin", async () => {
    const { PATCH } = await import("./route");
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: PhiBaseRole.Admin, enabled: true });
    const response = await PATCH(request("PATCH", { userId: 41, staff: true }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "admin_exclusive" });
    expect(mocks.upsertMembership).not.toHaveBeenCalled();
  });

  it("takes Staff away only through the Admin's guard", async () => {
    const { PATCH } = await import("./route");
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: PhiBaseRole.Staff | PhiBaseRole.Author, enabled: true });
    await PATCH(request("PATCH", { userId: 41, staff: false }));
    expect(mocks.guard).toHaveBeenCalled();
    expect(mocks.upsertMembership).toHaveBeenCalledWith({ userId: 41, siteId: 7, coreRoleFlags: PhiBaseRole.Author });
  });
});

describe("DELETE /api/site/admin/users", () => {
  it("removes the person through the one procedure and answers what it did", async () => {
    mocks.getById.mockResolvedValue(account([2, 7]));
    mocks.removePerson.mockResolvedValue({ accountDeleted: false, remainingSiteIds: [2] });
    const response = await DELETE(request("DELETE", undefined, "?userId=41"));

    expect(response.status).toBe(200);
    expect(mocks.removePerson).toHaveBeenCalledWith({ userId: 41, siteId: 7 });
    expect(await response.json()).toMatchObject({ userId: 41, siteId: 7, deleted: true, hardDeleted: false, remainingSiteIds: [2] });
  });

  it("answers 409 with the code and its sentence while the person still has a running subscription", async () => {
    const { PhisAccountDeletionRefused } = await import("@/lib/account-deletion");
    mocks.getById.mockResolvedValue(account([7]));
    mocks.removePerson.mockRejectedValue(new PhisAccountDeletionRefused("account_has_running_subscriptions"));
    const response = await DELETE(request("DELETE", undefined, "?userId=41"));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "account_has_running_subscriptions", error: "refused: account_has_running_subscriptions" });
  });
});

/*
 * The Site Maintainer reads the user list and a user's login history (owner, 2026-11-26); a user's record,
 * which the edit Form loads, stays the Site Admin's. The policy is checked for real at the end; here, which
 * read asks which guard.
 */
const forbidden = () => ({ context: null, error: NextResponse.json({ error: "Forbidden." }, { status: 403 }) });

describe("GET /api/site/admin/users", () => {

  it("answers the list through the Maintainer guard", async () => {
    vi.mocked(listAdminUsersForSite).mockResolvedValue(
      { rows: [], total: 0, siteTotal: 0, page: 1, pageSize: 20 } as never,
    );
    const response = await GET(request("GET"));

    expect(response.status).toBe(200);
    expect(mocks.maintainerGuard).toHaveBeenCalledTimes(1);
    expect(mocks.guard).not.toHaveBeenCalled();
  });

  it("answers the list with the Maintainer guard's refusal", async () => {
    mocks.maintainerGuard.mockResolvedValue(forbidden());
    const response = await GET(request("GET"));

    expect(response.status).toBe(403);
    expect(listAdminUsersForSite).not.toHaveBeenCalled();
  });

  it("hands the list the search as typed; the list finds a customer number's holder itself", async () => {
    vi.mocked(listAdminUsersForSite).mockResolvedValue(
      { rows: [], total: 0, siteTotal: 0, page: 1, pageSize: 20 } as never,
    );
    await GET(request("GET", undefined, "?search=exa-2600041"));
    expect(listAdminUsersForSite).toHaveBeenCalledWith(7, expect.objectContaining({ search: "exa-2600041" }));
  });

  it("gives every listed row its stored customer number, null where none was given", async () => {
    vi.mocked(listAdminUsersForSite).mockResolvedValue(
      { rows: [{ ...listRow(41), customerNumber: "EXA-2600041" }, { ...listRow(42), customerNumber: null }], total: 2, siteTotal: 2, page: 1, pageSize: 20 } as never,
    );
    expect((await (await GET(request("GET"))).json()).rows.map((row: { customerNumber: string | null }) => row.customerNumber))
      .toEqual(["EXA-2600041", null]);
  });

  it("answers a user's record with the stored customer number, null where none was given", async () => {
    mocks.getById.mockResolvedValue(account([7]));
    const response = await GET(request("GET", undefined, "?userId=41"));
    expect(response.status).toBe(200);
    expect((await response.json()).user).toMatchObject({ id: 41, customerNumber: "EXA-2600041" });
    expect(mocks.customerNumber).toHaveBeenCalledWith(expect.anything(), 7, 41);

    mocks.customerNumber.mockResolvedValue(null);
    expect((await (await GET(request("GET", undefined, "?userId=41"))).json()).user.customerNumber).toBeNull();
  });

  it("keeps a user's record to the Admin-only guard", async () => {
    mocks.guard.mockResolvedValue(forbidden());
    const response = await GET(request("GET", undefined, "?userId=41"));

    expect(response.status).toBe(403);
    expect(mocks.maintainerGuard).not.toHaveBeenCalled();
    expect(mocks.getById).not.toHaveBeenCalled();
  });
});

describe("GET /api/site/admin/users?historyUserId", () => {
  it("asks the Maintainer guard and answers the history", async () => {
    mocks.getById.mockResolvedValue(account([7]));
    mocks.history.mockResolvedValue([{ id: "s1" }]);
    const response = await GET(request("GET", undefined, "?historyUserId=41"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ userId: 41, sessions: [{ id: "s1" }] });
    expect(mocks.maintainerGuard).toHaveBeenCalledTimes(1);
    expect(mocks.guard).not.toHaveBeenCalled();
  });

  it("answers with the Maintainer guard's refusal", async () => {
    mocks.maintainerGuard.mockResolvedValue(forbidden());
    const response = await GET(request("GET", undefined, "?historyUserId=41"));

    expect(response.status).toBe(403);
    expect(mocks.history).not.toHaveBeenCalled();
  });

  // An unreadable id is the caller's mistake, not a request for the list.
  it("refuses an unreadable id instead of answering the list", async () => {
    const response = await GET(request("GET", undefined, "?historyUserId=12abc"));

    expect(response.status).toBe(400);
    expect(listAdminUsersForSite).not.toHaveBeenCalled();
  });

  it("is open to the Site Admin and the Maintainer, not to a Supporter or a member", () => {
    const reach = (flags: number) => canPhiViewerAccess({
      authenticated: true,
      roleClaims: flags === 0 ? [] : [{ providerId: PHI_CORE_ROLE_PROVIDER_ID, flags }],
      groupClaims: [],
    }, PHI_ACCESS_SITE_MAINTENANCE);

    expect(reach(PhiBaseRole.Admin)).toBe(true);
    expect(reach(PhiBaseRole.Maintainer)).toBe(true);
    expect(reach(PhiBaseRole.Supporter)).toBe(false);
    expect(reach(0)).toBe(false);
  });
});

const SHOP = "@acme/shop";

function listRow(id: number, coreRoleFlags = 0, effectiveCoreRoleFlags = coreRoleFlags) {
  return {
    id, displayName: `User ${id}`, emailNormalized: `u${id}@example.test`, accountType: "staff", enabled: true,
    flags: 0, siteFlags: 0, coreRoleFlags, effectiveCoreRoleFlags, lastLoginAt: null, createdAt: "x", companyName: null,
    firstName: null, lastName: null, levels: [] as { ladder: string; level: number }[],
  };
}

describe("GET /api/site/admin/users?userId with the standing", () => {
  it("answers own and effective Core roles and each counting ladder with its origins", async () => {
    mocks.getById.mockResolvedValue(account([7]));
    mocks.getMembership.mockResolvedValue({ coreRoleFlags: PhiBaseRole.Staff, enabled: true });
    mocks.available.mockResolvedValue(new Set([SHOP]));
    mocks.installed.mockReturnValue({
      [SHOP]: { flags: 1, manifest: { addonId: SHOP, levels: 15, duties: [{ bit: 0, label: "Invoices", description: "Issues invoices." }] } },
    });
    mocks.teamRoles.mockResolvedValue([{ group_id: 5, group_name: "Accounting", team_level: 3, role_flags: PhiBaseRole.Accountant }]);
    mocks.ladderRows.mockResolvedValue([
      { ladder_key: SHOP, level: 3, duties: 0, group_id: null, group_name: null, team_level: null },
      { ladder_key: SHOP, level: 3, duties: 1 | 8, group_id: 5, group_name: "Accounting", team_level: 3 },
      { ladder_key: "@acme/gone", level: 15, duties: 0, group_id: null, group_name: null, team_level: null },
    ]);

    const { user } = await (await GET(request("GET", undefined, "?userId=41"))).json();

    expect(user.coreRoleFlags).toBe(PhiBaseRole.Staff);
    expect(user.effectiveCoreRoleFlags).toBe(PhiBaseRole.Staff | PhiBaseRole.Accountant);
    // Undeclared duty bits and ladders that do not count here are not shown.
    expect(user.standing.ladders).toEqual([{
      ladder: SHOP, level: 3, duties: 1, inactiveReason: null,
      origins: [
        { origin: { kind: "personal" }, level: 3, duties: 0 },
        { origin: { kind: "team", groupId: 5, groupName: "Accounting", teamLevel: 3 }, level: 3, duties: 1 },
      ],
    }]);
    expect(user.addonRoles).toBeUndefined();
  });
});

describe("GET /api/site/admin/users, the list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.guard.mockResolvedValue({ context: { site: SITE, session: { userId: 1 } }, error: null });
    mocks.maintainerGuard.mockResolvedValue({ context: { site: SITE, session: { userId: 1 } }, error: null });
    vi.mocked(listAdminUsersForSite).mockResolvedValue(
      { rows: [listRow(10, PhiBaseRole.Staff, PhiBaseRole.Staff | PhiBaseRole.Accountant), listRow(11)], total: 2, siteTotal: 2, page: 1, pageSize: 20 } as never,
    );
    mocks.available.mockResolvedValue(new Set([SHOP]));
    mocks.installed.mockReturnValue({ [SHOP]: { flags: 1, manifest: { addonId: SHOP } } });
  });

  async function list(query = "") {
    const response = await GET(request("GET", undefined, query));
    return { response, body: await response.clone().json() };
  }

  it("shows each user's own roles and the effective ones, Teams' included", async () => {
    const { body } = await list();
    expect(body.rows[0]).toMatchObject({ roleTags: ["staff"], effectiveRoleTags: ["accountant", "staff"], effectiveCoreRoleFlags: PhiBaseRole.Staff | PhiBaseRole.Accountant });
    expect(body.rows[0].addonRoles).toBeUndefined();
  });

  it("filters by account type staff or customer and reads any other value as all", async () => {
    await list("?accountType=staff");
    await list("?accountType=Customer");
    await list("?accountType=roles");
    await list("?accountType=auth");

    expect(vi.mocked(listAdminUsersForSite).mock.calls.map(call => call[1]?.accountType))
      .toEqual(["staff", "customer", "all", "all"]);
  });

  it("filters by ladder, at a level or by duties", async () => {
    await list(`?ladder=${encodeURIComponent(SHOP)}`);
    await list(`?ladder=${encodeURIComponent(SHOP)}&minLevel=7`);
    await list(`?ladder=${encodeURIComponent(SHOP)}&duties=3`);
    expect(vi.mocked(listAdminUsersForSite).mock.calls.map((call) => call[1]?.ladder)).toEqual([
      { ladder: SHOP, minLevel: undefined, duties: undefined },
      { ladder: SHOP, minLevel: 7, duties: undefined },
      { ladder: SHOP, minLevel: undefined, duties: 3 },
    ]);
  });

  it("hands the list the ladders that count here, which match a ladder that does not to the Admins alone", async () => {
    await list("?ladder=%40nobody%2Fnone");
    const options = vi.mocked(listAdminUsersForSite).mock.calls[0]![1]!;
    expect(options.ladder?.ladder).toBe("@nobody/none");
    expect(options.ladders.has("@nobody/none")).toBe(false);
    expect([...options.ladders.keys()]).toContain("@phis/server/core:accounting");
  });

  it("answers each user's effective levels with the ladder's label, in the Site's ladder order", async () => {
    mocks.installed.mockReturnValue({ [SHOP]: { flags: 1, manifest: { addonId: SHOP, name: "Shop", levels: 13 } } });
    vi.mocked(listAdminUsersForSite).mockResolvedValue({
      rows: [
        { ...listRow(10, PhiBaseRole.Accountant), levels: [{ ladder: "@phis/server/core:accounting", level: 15 }, { ladder: SHOP, level: 7 }] },
        listRow(11),
      ],
      total: 2, siteTotal: 2, page: 1, pageSize: 20,
    } as never);
    const { body } = await list();
    expect(body.rows[0].levels).toEqual([
      { ladder: "@phis/server/core:accounting", label: "Accounting", level: 15 },
      { ladder: SHOP, label: "Shop", level: 7 },
    ]);
    expect(body.rows[1].levels).toEqual([]);
  });

  it("refuses malformed filters and the old addonId/addonRole with 400 and does not query", async () => {
    for (const query of ["?ladder=shop", `?ladder=${encodeURIComponent(SHOP)}&minLevel=2`, `?ladder=${encodeURIComponent(SHOP)}&duties=64`, `?addonId=${encodeURIComponent(SHOP)}`]) {
      expect((await GET(request("GET", undefined, query))).status).toBe(400);
    }
    expect(listAdminUsersForSite).not.toHaveBeenCalled();
  });
});
