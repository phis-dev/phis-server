import "server-only";

import { getUserAccountById } from "@/db/user-accounts";
import { getUserProfileByUserId } from "@/db/user-profiles";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { notifyPhiPerson } from "@/lib/notifications/enqueue";
import { PHI_CORE_AUTH_METHODS, type PhiCoreAuthMethodKey } from "@/lib/site-auth/contracts";

/** The `identity_id` a request names, or null where it is no number a row can have. */
export function readPhiIdentityId(value: string | null) {
  const id = value && /^[1-9][0-9]{0,9}$/u.test(value) ? Number(value) : null;
  return id !== null && id <= 2_147_483_647 ? id : null;
}

/**
 * The log line and the mail after a provider was taken off an account. The mail goes to the primary
 * address the account has now, named as an address: an Admin's unlink reaches the person even where their
 * membership is disabled, and no later change of the address redirects it. A failed mail is logged and
 * changes nothing, the identity is gone.
 */
export async function announcePhiIdentityUnlinked(input: {
  site: { id: number; key: string; defaultLocale: string };
  userId: number;
  actorUserId: number;
  identityId: number;
  providerKey: string;
  revokedSessions: number;
  byAdministrator: boolean;
  method: string;
  path: string;
}) {
  logRuntimeEvent("info", "auth.identity.unlinked", {
    message: input.byAdministrator
      ? "A Site's staff unlinked a sign-in provider from a member's account."
      : "An account unlinked a sign-in provider.",
    siteKey: input.site.key,
    userId: input.actorUserId,
    targetType: "user",
    targetId: input.userId,
    method: input.method,
    path: input.path,
    meta: {
      identityId: input.identityId,
      providerKey: input.providerKey,
      byAdministrator: input.byAdministrator,
      revokedSessions: input.revokedSessions,
    },
  });
  try {
    const [account, profile] = await Promise.all([
      getUserAccountById(input.userId),
      getUserProfileByUserId(input.userId),
    ]);
    if (!account?.emailNormalized) return;
    await notifyPhiPerson({
      siteId: input.site.id,
      occasion: "identity_unlinked",
      recipient: { address: account.emailNormalized, locale: account.preferredLocale ?? input.site.defaultLocale },
      params: {
        providerName: PHI_CORE_AUTH_METHODS[input.providerKey as PhiCoreAuthMethodKey]?.label ?? input.providerKey,
        recipientName: [profile?.firstName, profile?.lastName].map((part) => part?.trim()).filter(Boolean).join(" "),
        byAdministrator: input.byAdministrator,
      },
    });
  } catch (error) {
    logRuntimeEvent("error", "mail.failed", {
      siteKey: input.site.key,
      targetType: "user",
      targetId: input.userId,
      message: "The notice about an unlinked sign-in provider could not be queued.",
      error: normalizeLogThrowable(error),
      meta: { template: "identity_unlinked" },
    });
  }
}
