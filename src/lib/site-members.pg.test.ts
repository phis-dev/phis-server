import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PhiBaseRole } from "@phis/contracts/access";

import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { getPool } from "@/lib/db";
import { addPhisSiteMember, readPhisRoleFlags, setPhisSiteMemberCoreRoles } from "./site-members";

// The setup mail is the notification stack's; what is under test is who becomes what.
const sent = vi.hoisted(() => [] as number[]);
vi.mock("@/lib/notifications/password-setup", () => ({
  sendPhiPasswordSetupMail: async (input: { userId: number }) => {
    sent.push(input.userId);
    return "pgtest-message";
  },
}));

describe("adding members and setting Core roles against PostgreSQL", () => {
  let site: PhiTestSite;
  let other: PhiTestSite;
  const operator = { kind: "operator" } as const;
  const siteOf = (entry: PhiTestSite) => ({ id: entry.id, key: entry.key, defaultLocale: "en" });

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("members");
    other = await createPhiTestSite("members-other");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("adds a member nobody can sign in as yet, and mails the setup link", async () => {
    const email = `${site.key}-new@example.invalid`;
    const added = await addPhisSiteMember(siteOf(site), { email, firstName: null, lastName: null, roleFlags: 0 }, operator);
    expect(added).toMatchObject({ email, coreRoleFlags: 0, changePassword: true, linkedExistingAccount: false, setupMailSent: true });
    expect(sent).toContain(added.userId);
    const { rows: [account] } = await getPool().query<{ flags: number; profiles: string }>(
      `SELECT a.flags, (SELECT COUNT(*) FROM phis.user_profiles p WHERE p.user_id = a.id)::text AS profiles
       FROM phis.user_accounts a WHERE a.id = $1`,
      [added.userId],
    );
    expect(account!.profiles).toBe("0");
    await expect(addPhisSiteMember(siteOf(site), { email, firstName: null, lastName: null, roleFlags: 0 }, operator))
      .rejects.toMatchObject({ code: "account_exists" });
  });

  it("links an account another Site holds without touching it", async () => {
    const email = `${site.key}-shared@example.invalid`;
    const first = await addPhisSiteMember(siteOf(other), { email, firstName: "Ada", lastName: "Lovelace", roleFlags: 0 }, operator);
    sent.length = 0;
    const linked = await addPhisSiteMember(siteOf(site), { email, firstName: "X", lastName: "Y", roleFlags: 0 }, operator);
    expect(linked).toMatchObject({ userId: first.userId, linkedExistingAccount: true, changePassword: false, setupMailSent: false });
    expect(sent).toEqual([]);
    const { rows: [profile] } = await getPool().query<{ first_name: string }>(
      "SELECT first_name FROM phis.user_profiles WHERE user_id = $1",
      [first.userId],
    );
    expect(profile!.first_name).toBe("Ada");
  });

  it("sets Core roles exactly, refusing Admin with another role and a member's own roles", async () => {
    const added = await addPhisSiteMember(siteOf(site), { email: `${site.key}-roles@example.invalid`, firstName: null, lastName: null, roleFlags: 0 }, operator);
    const staff = await setPhisSiteMemberCoreRoles(siteOf(site), { userId: added.userId, roleFlags: readPhisRoleFlags(["maintainer", "staff"]) }, operator);
    // Every other Core role gives Staff: the bit is not stored next to one.
    expect(staff.roleTags).toEqual(["maintainer"]);
    expect(staff.previousRoleTags).toEqual([]);
    expect((await setPhisSiteMemberCoreRoles(siteOf(site), { userId: added.userId, roleFlags: PhiBaseRole.Staff }, operator)).roleTags).toEqual(["staff"]);
    await expect(setPhisSiteMemberCoreRoles(siteOf(site), { userId: added.userId, roleFlags: PhiBaseRole.Admin | PhiBaseRole.Staff }, operator))
      .rejects.toMatchObject({ code: "admin_exclusive" });
    await expect(setPhisSiteMemberCoreRoles(siteOf(site), { userId: added.userId, roleFlags: 0 }, { kind: "member", userId: added.userId }))
      .rejects.toMatchObject({ code: "own_roles" });
    await expect(setPhisSiteMemberCoreRoles(siteOf(other), { userId: added.userId, roleFlags: 0 }, operator))
      .rejects.toMatchObject({ code: "not_member" });
    expect(() => readPhisRoleFlags(["boss"])).toThrow(/not a Core role/);
    const cleared = await setPhisSiteMemberCoreRoles(siteOf(site), { userId: added.userId, roleFlags: 0 }, operator);
    expect(cleared.roleTags).toEqual([]);
  });
});
