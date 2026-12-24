import "server-only";

import { pickSiteAuthMethod, type SiteAuthMethod } from "@/db/site-auth";
import { projectSiteAuthMethods } from "@/db/site-auth-config.mts";
import { listUserAuthIdentities } from "@/db/site-auth";
import {
  deletePhiAccountIdentityWithDb,
  hasPhiOwnPasswordWithDb,
  listPhiAccountPasskeyHostsWithDb,
  listPhiAccountSignInSitesWithDb,
  lockPhiAccountForSignInRemoval,
  revokePhiSessionsOfAuthMethodWithDb,
} from "@/db/user-auth-identities";
import { withTransaction } from "@/lib/db";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { isPasswordMethodEnabledIn } from "@/lib/site-auth/password-method";

type SignInSite = Awaited<ReturnType<typeof listPhiAccountSignInSitesWithDb>>[number];
type LinkedIdentity = { providerKey: string; issuer: string };

/**
 * Whether the account can still sign in to this Site with what it would keep: a password it set itself
 * where the Site takes passwords, a passkey of the Site's current host where passkey sign-in is on, or a
 * linked identity whose provider the Site offers, with the issuer the Site's installation asks for.
 * "Forgot password" counts for nothing here: it is recovery, not a way in.
 */
export function phiSiteKeepsSignIn(
  site: SignInSite,
  kept: {
    hasOwnPassword: boolean;
    passkeys: readonly { siteId: number; rpId: string | null }[];
    identities: readonly LinkedIdentity[];
  },
) {
  if (!site.config) return false;
  const methods = projectSiteAuthMethods(site.siteId, site.config);
  if (pickSiteAuthMethod(methods, "passkey", "primary")?.enabled === true) {
    const { rpId } = resolvePasskeyRelyingParty(site.publicBaseUrl);
    if (kept.passkeys.some((passkey) => passkey.siteId === site.siteId && passkey.rpId === rpId)) return true;
  }
  return phiSiteTakesPasswordOrIdentity(methods, kept);
}

/**
 * The part of `phiSiteKeepsSignIn` a passkey is not needed for: a password the account set itself where the
 * Site takes passwords, or a linked identity the Site's installation of that provider accepts.
 */
export function phiSiteTakesPasswordOrIdentity(
  methods: readonly SiteAuthMethod[],
  kept: { hasOwnPassword: boolean; identities: readonly LinkedIdentity[] },
) {
  if (kept.hasOwnPassword && isPasswordMethodEnabledIn(methods)) return true;
  return kept.identities.some((identity) => {
    const method = pickSiteAuthMethod(methods, identity.providerKey, "primary");
    return method?.enabled === true && method.provider?.enabled === true &&
      Boolean(method.provider.secretReference) && method.provider.issuer === identity.issuer;
  });
}

export type PhiIdentityUnlinkOutcome =
  | { ok: true; providerKey: string; revokedSessions: number }
  | { ok: false; reason: "identity_not_found" | "last_sign_in_method" };

/**
 * Takes one linked provider identity off an account. The identity belongs to the account and not to a
 * Site, so no Site the account has an enabled membership of may lose its way in: refused where one has a
 * way in before the removal and none after it (a Site that offers the account none today is not made worse
 * and does not block). Which one it is is never said. The account's sessions that signed in with that provider end, on every Site, except
 * `keepSessionId`. A constant number of statements, whatever the number of Sites.
 */
export async function unlinkPhiAccountIdentity(input: {
  userId: number;
  identityId: number;
  keepSessionId: string | null;
}): Promise<PhiIdentityUnlinkOutcome> {
  return withTransaction(async (client) => {
    await lockPhiAccountForSignInRemoval(client, input.userId);
    const identities = await listUserAuthIdentities(input.userId, client);
    const identity = identities.find((entry) => entry.id === input.identityId);
    if (!identity) return { ok: false, reason: "identity_not_found" };

    const sites = await listPhiAccountSignInSitesWithDb(client, input.userId);
    const before = {
      hasOwnPassword: await hasPhiOwnPasswordWithDb(client, input.userId),
      passkeys: await listPhiAccountPasskeyHostsWithDb(client, input.userId),
      identities,
    };
    const after = { ...before, identities: identities.filter((entry) => entry.id !== identity.id) };
    if (sites.some((site) => phiSiteKeepsSignIn(site, before) && !phiSiteKeepsSignIn(site, after))) {
      return { ok: false, reason: "last_sign_in_method" };
    }

    await deletePhiAccountIdentityWithDb(client, { userId: input.userId, identityId: identity.id });
    const revokedSessions = await revokePhiSessionsOfAuthMethodWithDb(client, {
      userId: input.userId,
      methodKey: identity.providerKey,
      keepSessionId: input.keepSessionId,
    });
    return { ok: true, providerKey: identity.providerKey, revokedSessions };
  });
}
