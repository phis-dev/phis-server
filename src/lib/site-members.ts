import "server-only";

import { randomBytes } from "node:crypto";

import { PHI_BASE_ROLE_OPTIONS, PhiBaseRole, PhiUserEmailSource, isPhiAdminExclusiveViolation } from "@phis/contracts/access";

import { ensureUserAccount, getUserAccountByEmail, getUserAccountById } from "@/db/user-accounts";
import { getUserProfileByUserId, upsertUserProfile } from "@/db/user-profiles";
import { getUserSiteMembership, upsertUserSiteMembership } from "@/db/user-site-memberships";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { hasPhiFlag } from "@/lib/helpers/flags";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { sendPhiPasswordSetupMail } from "@/lib/notifications/password-setup";
import { hashPassword } from "@/lib/password";

/**
 * Adding a person to a Site and setting their Core roles: the one implementation the Admin's Users page
 * (`/api/site/admin/users`) and the operator's `phis site member add` / `phis site role set` share. The
 * caller says who acts; the rules the act is held to are here, not in the caller.
 */

/**
 * The Core roles as they are stored: Staff is given by every other Core role (`isPhiSiteStaff`: any role at
 * all), so its bit is kept only where it stands alone. Applied where roles are written; roles already stored
 * are not touched.
 */
export function normalizePhisCoreRoleFlags(flags: number): number {
  return (flags & ~PhiBaseRole.Staff) !== 0 ? flags & ~PhiBaseRole.Staff : flags;
}

/** Who acts on a Site: the operator through the CLI, or a member through the Site. */
export type PhisSiteActor = { kind: "operator" } | { kind: "member"; userId: number };

export type PhisSiteMemberErrorCode = "account_exists" | "admin_exclusive" | "not_member" | "own_roles";

/** A refused act, with the code a route answers it with. Nothing was written. */
export class PhisSiteMemberError extends Error {
  readonly code: PhisSiteMemberErrorCode;

  constructor(code: PhisSiteMemberErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export function buildPhisRoleTags(coreRoleFlags: number) {
  return PHI_BASE_ROLE_OPTIONS.filter((option) => hasPhiFlag(coreRoleFlags, option.flag)).map((option) => option.value);
}

/**
 * Core roles by name (`admin`, `maintainer`, `builder`, `publisher`, `author`, `supporter`, `accountant`,
 * `staff`), strictly: an unknown name is an error, not a role nobody gets.
 */
export function readPhisRoleFlags(names: readonly string[]) {
  let flags = 0;
  for (const name of names) {
    const option = PHI_BASE_ROLE_OPTIONS.find((entry) => entry.value === name.trim().toLowerCase());
    if (!option) {
      throw new Error(`"${name}" is not a Core role; the roles are ${PHI_BASE_ROLE_OPTIONS.map((entry) => entry.value).join(", ")}.`);
    }
    flags |= option.flag;
  }
  return flags;
}

export type PhisSiteMemberAdded = {
  userId: number;
  email: string;
  coreRoleFlags: number;
  roleTags: string[];
  /** A new account, whose owner sets a password through the setup mail (or a passkey once signed in). */
  changePassword: boolean;
  /** The address already had an account on another Site; it became a member here and nothing else. */
  linkedExistingAccount: boolean;
  /** Whether the password setup mail went out; false where it failed (logged) or was not owed. */
  setupMailSent: boolean;
};

/**
 * Makes `email` a member of the Site with `roleFlags`.
 *
 * A new address gets an account nobody can sign in to yet: a random password hash nobody knows and
 * `MustChangePassword`, and the password setup mail, as when an Admin adds somebody. An address that has
 * an account on other Sites only gains the membership -- its password, flags and profile reach every Site
 * it uses -- and a profile is written only where none exists. An address that is already a member is
 * refused.
 */
export async function addPhisSiteMember(
  site: { id: number; key: string; defaultLocale: string },
  input: {
    email: string;
    firstName: string | null;
    lastName: string | null;
    displayName?: string | null;
    companyName?: string | null;
    roleFlags: number;
  },
  actor: PhisSiteActor,
): Promise<PhisSiteMemberAdded> {
  if (isPhiAdminExclusiveViolation(input.roleFlags)) {
    throw new PhisSiteMemberError("admin_exclusive", "An Admin holds every role already; Admin cannot be combined with another Core role.");
  }
  input = { ...input, roleFlags: normalizePhisCoreRoleFlags(input.roleFlags) };
  const profile = input.firstName && input.lastName
    ? {
        firstName: input.firstName,
        lastName: input.lastName,
        displayName: input.displayName ?? null,
        companyName: input.companyName ?? null,
      }
    : null;

  const existing = await getUserAccountByEmail(input.email);
  if (existing?.siteIds.includes(site.id)) {
    throw new PhisSiteMemberError("account_exists", "Account already exists.");
  }
  if (existing) {
    await upsertUserSiteMembership({ userId: existing.id, siteId: site.id, coreRoleFlags: input.roleFlags });
    if (profile && !await getUserProfileByUserId(existing.id)) {
      await upsertUserProfile({ userId: existing.id, ...profile });
    }
    auditMember(site, actor, "site.member.added", existing.id, { linkedExistingAccount: true, coreRoleFlags: input.roleFlags });
    return {
      userId: existing.id,
      email: existing.emailNormalized,
      coreRoleFlags: input.roleFlags,
      roleTags: buildPhisRoleTags(input.roleFlags),
      changePassword: false,
      linkedExistingAccount: true,
      setupMailSent: false,
    };
  }

  let account: Awaited<ReturnType<typeof ensureUserAccount>>;
  try {
    account = await ensureUserAccount({
      email: input.email,
      siteId: site.id,
      emailSource: actor.kind === "operator" ? PhiUserEmailSource.Operator : PhiUserEmailSource.Admin,
      passwordHash: await hashPassword(randomBytes(32).toString("hex")),
      // Nobody has asked this person which language they want, so the column stays empty and their
      // browser answers for them. Writing the Site default here said they had chosen it.
      preferredLocale: null,
      flags: PhiUserAccountFlag.MustChangePassword,
      reuseExisting: false,
    });
  } catch (error) {
    // Somebody registered the address between the lookup above and this write.
    if (error instanceof Error && error.message === "ACCOUNT_EXISTS") {
      throw new PhisSiteMemberError("account_exists", "Account already exists.");
    }
    throw error;
  }
  if (profile) {
    await upsertUserProfile({ userId: account.id, ...profile });
  }
  await upsertUserSiteMembership({ userId: account.id, siteId: site.id, coreRoleFlags: input.roleFlags });

  let setupMailSent = false;
  try {
    const messageId = await sendPhiPasswordSetupMail({ site, userId: account.id, locale: site.defaultLocale });
    setupMailSent = true;
    logRuntimeEvent("info", "mail.sent", {
      siteKey: site.key,
      area: "admin-users",
      userId: account.id,
      targetType: "user",
      targetId: account.id,
      message: "Password reset mail sent.",
      meta: { messageId, template: "password-reset" },
    });
  } catch (mailError) {
    logRuntimeEvent("error", "mail.failed", {
      siteKey: site.key,
      area: "admin-users",
      userId: account.id,
      targetType: "user",
      targetId: account.id,
      message: "Password reset mail failed.",
      error: normalizeLogThrowable(mailError),
      meta: { template: "password-reset" },
    });
  }
  auditMember(site, actor, "site.member.added", account.id, { linkedExistingAccount: false, coreRoleFlags: input.roleFlags });
  return {
    userId: account.id,
    email: input.email,
    coreRoleFlags: input.roleFlags,
    roleTags: buildPhisRoleTags(input.roleFlags),
    changePassword: true,
    linkedExistingAccount: false,
    setupMailSent,
  };
}

export type PhisSiteMemberRoles = {
  userId: number;
  email: string;
  coreRoleFlags: number;
  roleTags: string[];
  previousCoreRoleFlags: number;
  previousRoleTags: string[];
};

/**
 * Sets a member's own Core roles to exactly `roleFlags` (AUTHORIZATION.md section 5). Admin together with
 * any other role is refused (`admin_exclusive`), and so is a member changing their own roles. The roles a
 * person holds through Teams are the Teams' and are not touched. Once the person is Staff, levels on
 * Add-on ladders can be granted (`phis grant set`).
 */
export async function setPhisSiteMemberCoreRoles(
  site: { id: number; key: string },
  input: { userId: number; roleFlags: number },
  actor: PhisSiteActor,
): Promise<PhisSiteMemberRoles> {
  if (actor.kind === "member" && actor.userId === input.userId) {
    throw new PhisSiteMemberError("own_roles", "Role changes are not allowed for your own account.");
  }
  if (isPhiAdminExclusiveViolation(input.roleFlags)) {
    throw new PhisSiteMemberError("admin_exclusive", "An Admin holds every role already; Admin cannot be combined with another Core role.");
  }
  input = { ...input, roleFlags: normalizePhisCoreRoleFlags(input.roleFlags) };
  const [account, membership] = await Promise.all([
    getUserAccountById(input.userId),
    getUserSiteMembership(input.userId, site.id),
  ]);
  if (!account || !membership) {
    throw new PhisSiteMemberError("not_member", `User ${input.userId} is not a member of ${site.key}.`);
  }
  const previous = membership.coreRoleFlags;
  if (previous !== input.roleFlags) {
    await upsertUserSiteMembership({ userId: input.userId, siteId: site.id, coreRoleFlags: input.roleFlags });
    auditMember(site, actor, "site.member.roles_set", input.userId, { from: previous, to: input.roleFlags });
  }
  return {
    userId: input.userId,
    email: account.emailNormalized,
    coreRoleFlags: input.roleFlags,
    roleTags: buildPhisRoleTags(input.roleFlags),
    previousCoreRoleFlags: previous,
    previousRoleTags: buildPhisRoleTags(previous),
  };
}

function auditMember(site: { key: string }, actor: PhisSiteActor, event: string, userId: number, meta: Record<string, unknown>) {
  logRuntimeEvent("info", event, {
    message: event === "site.member.added" ? "A person was added to the Site." : "A member's Core roles were set.",
    siteKey: site.key,
    userId: actor.kind === "member" ? actor.userId : null,
    actorRole: actor.kind,
    targetType: "user",
    targetId: userId,
    meta,
  });
}
