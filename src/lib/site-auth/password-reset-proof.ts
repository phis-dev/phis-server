import "server-only";

import type { NextRequest } from "next/server";

import { listUserAuthIdentities, pickSiteAuthMethod, readSiteAuthSettings } from "@/db/site-auth";
import { listConfirmedSecondFactorMethodKeys } from "@/db/user-auth-factors";
import { getSessionFromRequest } from "@/db/user-sessions";
import { FACTOR_CHALLENGE_TTL_SECONDS } from "@/lib/auth";

/** The sign-ins that show more than the mailbox: a passkey, or a provider linked to the account. */
const PROOF_SESSION_METHOD_KEYS: readonly string[] = ["passkey", "google", "apple", "github", "microsoft"];

export const PASSWORD_RESET_PROOF_REQUIRED_RESPONSE = {
  code: "proof_required",
  error: "This account has a passkey. Confirm with it, or sign in with a linked provider first, then submit again.",
} as const;

/** Where this Site can take no proof from the account. It never names the Site that can. */
export const PASSWORD_RESET_PROOF_UNAVAILABLE_RESPONSE = {
  code: "proof_unavailable",
  error: "This password can't be reset here. Reset it on the site where your passkey is set up, or ask an administrator to reset your second factor.",
} as const;

/** Whether this Site holds a passkey of the account that can answer on the host it has now. */
export async function hasSiteResetPasskey(siteId: number, userId: number) {
  return (await listConfirmedSecondFactorMethodKeys(userId, siteId)).includes("passkey");
}

/**
 * Whether the account can prove itself on this Site at all: with a passkey of it, or by signing in with a
 * linked provider the Site offers. Decides only which refusal is said.
 */
export async function canGiveResetProof(siteId: number, userId: number) {
  if (await hasSiteResetPasskey(siteId, userId)) return true;
  const [{ methods }, identities] = await Promise.all([
    readSiteAuthSettings(siteId),
    listUserAuthIdentities(userId),
  ]);
  return identities.some((identity) => pickSiteAuthMethod(methods, identity.providerKey, "primary")?.enabled === true);
}

/**
 * Whether this browser signed in to the account with a passkey or a linked provider a moment ago. A sign-in
 * still waiting for its second factor counts: the provider or passkey has answered already. The age is the
 * session's own (`createdAt`, when the sign-in presented its credential): `authenticatedAt` is stamped anew
 * when a changed policy re-checks an old session, which proves nothing about who holds it now.
 */
export async function hasRecentResetProofSession(request: NextRequest, siteId: number, userId: number) {
  const session = await getSessionFromRequest(request, siteId, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  return Boolean(
    session &&
    session.userId === userId &&
    session.authMethodKeys.some((key) => PROOF_SESSION_METHOD_KEYS.includes(key)) &&
    session.createdAt &&
    Date.parse(session.createdAt) + FACTOR_CHALLENGE_TTL_SECONDS * 1000 > Date.now(),
  );
}
