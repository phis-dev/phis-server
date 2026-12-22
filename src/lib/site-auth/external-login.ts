import "server-only";

import { phiUserEmailSourceForProvider } from "@phis/contracts/access";

import { getUserAccountByEmail, getUserAccountById, ensureUserAccountWithDb } from "@/db/user-accounts";
import {
  readSiteAuthSettings,
  getUserIdByExternalIdentity,
  linkExternalIdentity,
} from "@/db/site-auth";
import {
  getUserSiteMembership,
  upsertUserSiteMembership,
  userHoldsCoreRoleOnAnySite,
} from "@/db/user-site-memberships";
import { schedulePhisUserEventDelivery } from "@/lib/addons/user-events";
import { PhiBaseRole } from "@/lib/constants/phi-base-roles";
import { withTransaction } from "@/lib/db";
import type { ExternalProfile } from "@/lib/site-auth/external-profile";
import { decideExternalAccountResolution } from "@/lib/site-auth/account-linking";
import { isUserAccountEnabled } from "@/lib/user-flags";

export type ValidatedExternalIdentity = {
  issuer: string;
  subject: string;
  providerKey: string;
  email: string | null;
  emailVerified: boolean;
  /** Names and picture the provider supplied; filled into empty fields after the login, see external-profile.ts. */
  profile?: ExternalProfile | null;
};

export type ExternalLoginResolution =
  | {
      ok: true;
      userId: number;
      linked: boolean;
      created: boolean;
      /** The Site's auth settings as read here, for the session that begins next. */
      settings: Awaited<ReturnType<typeof readSiteAuthSettings>>;
    }
  | { ok: false; code: "link_required"; userId: number }
  | {
      ok: false;
      code:
        | "account_disabled"
        | "membership_required"
        | "registration_disabled"
        | "verified_email_required";
    };

export async function resolveExternalLogin(input: {
  siteId: number;
  identity: ValidatedExternalIdentity;
  trustedForAutoLink: boolean;
}): Promise<ExternalLoginResolution> {
  const settings = await readSiteAuthSettings(input.siteId);
  const policy = settings.policy;
  if (!policy) {
    return { ok: false, code: "registration_disabled" };
  }

  const identityUserId = await getUserIdByExternalIdentity(
    input.identity.issuer,
    input.identity.subject,
  );
  const emailUser = input.identity.email && input.identity.emailVerified
    ? await getUserAccountByEmail(input.identity.email)
    : null;
  const candidateUserId = identityUserId ?? emailUser?.id ?? null;
  const [candidateUser, membership] = candidateUserId
    ? await Promise.all([
        getUserAccountById(candidateUserId),
        getUserSiteMembership(candidateUserId, input.siteId),
      ])
    : [null, null];
  // The identity is linked to the account, not to this Site: an Admin anywhere is privileged here too.
  // Only asked where a link is in question.
  const privileged = !identityUserId && emailUser
    ? await userHoldsCoreRoleOnAnySite(emailUser.id, PhiBaseRole.Admin)
    : false;

  const decision = decideExternalAccountResolution({
    identityUserId,
    emailUserId: emailUser?.id ?? null,
    hasMembership: Boolean(membership),
    accountEnabled: candidateUser ? isUserAccountEnabled(candidateUser.flags) && (membership?.enabled ?? true) : true,
    emailVerified: input.identity.emailVerified && Boolean(input.identity.email),
    registrationMode: policy.registrationMode,
    linkingMode: policy.existingAccountLinking,
    trustedForAutoLink: input.trustedForAutoLink,
    privileged,
    allowPrivilegedAutoLink: policy.allowPrivilegedAutoLink,
  });

  if (decision === "account-disabled") {
    return { ok: false, code: "account_disabled" };
  }
  if (decision === "link-required") {
    if (!candidateUserId) {
      return { ok: false, code: "verified_email_required" };
    }
    return { ok: false, code: "link_required", userId: candidateUserId };
  }
  if (decision === "membership-required") {
    return { ok: false, code: "membership_required" };
  }
  if (decision === "registration-disabled") {
    return { ok: false, code: "registration_disabled" };
  }
  if (decision === "verified-email-required") {
    return { ok: false, code: "verified_email_required" };
  }

  if (decision === "use-linked-user" && identityUserId) {
    if (!membership) {
      await upsertUserSiteMembership({ userId: identityUserId, siteId: input.siteId });
    }
    return { ok: true, userId: identityUserId, linked: true, created: false, settings };
  }

  const identity = {
    issuer: input.identity.issuer,
    subject: input.identity.subject,
    providerKey: input.identity.providerKey,
  };
  if (decision === "create-user") {
    // Account and identity in one transaction: an account without either a password or an identity
    // could never be signed in to.
    const createdUser = await withTransaction(async (client) => {
      const account = await ensureUserAccountWithDb(client, {
        email: input.identity.email!,
        siteId: input.siteId,
        emailSource: phiUserEmailSourceForProvider(input.identity.providerKey),
        preferredLocale: null,
        flags: 0,
        reuseExisting: false,
      });
      await linkExternalIdentity({ userId: account.id, ...identity }, client);
      return account;
    });
    schedulePhisUserEventDelivery(createdUser.registered);
    return { ok: true, userId: createdUser.id, linked: false, created: true, settings };
  }

  const userId = emailUser?.id ?? null;
  if (!userId) {
    return { ok: false, code: "verified_email_required" };
  }
  if (decision === "link-existing-user" && !membership) {
    await upsertUserSiteMembership({ userId, siteId: input.siteId });
  }
  await linkExternalIdentity({ userId, ...identity });
  return { ok: true, userId, linked: true, created: false, settings };
}
