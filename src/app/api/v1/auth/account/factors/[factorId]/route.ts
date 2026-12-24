import { NextRequest, NextResponse } from "next/server";

import { listUserAuthIdentities, pickSiteAuthMethod, readSiteAuthSettings } from "@/db/site-auth";
import { getUserAccountById } from "@/db/user-accounts";
import { lockPhiAccountForSignInRemoval } from "@/db/user-auth-identities";
import { deleteUserAuthFactor, listUserAuthFactors, PHI_AUTH_FACTOR_TYPES } from "@/db/user-auth-factors";
import { listUserPasskeys } from "@/db/user-passkeys";
import { withTransaction } from "@/lib/db";
import { enabledSecondFactorMethodKeys } from "@/lib/site-auth/assurance";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { readPhiFactorDemand } from "@/lib/site-auth/contracts";
import { decideFactorRemoval, type RemovableFactor } from "@/lib/site-auth/factor-removal";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ factorId: string }> };

const REFUSALS = {
  last_required_factor: "The Site requires a second factor; this is the last one.",
  last_sign_in_method: "This passkey is the last way to sign in to this account.",
} as const;

/**
 * Removes one of the account's own factors: authenticator app, passkey or e-mail code. `409` with `code`
 * `last_required_factor` where the Site asks this person for a second factor and no other usable one
 * that meets the level is left, and `last_sign_in_method` for the last passkey of an account with no password the Site accepts
 * and no linked provider it offers. An unfinished TOTP enrollment always goes. Answers `{ ok }`.
 */
export async function DELETE(request: NextRequest, context: Context) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const factorId = (await context.params).factorId;
  const [settings, user] = await Promise.all([
    readSiteAuthSettings(session.siteId),
    getUserAccountById(session.userId),
  ]);
  const relyingParty = resolvePasskeyRelyingParty(site.publicBaseUrl);
  // Under the account's row lock, shared with unlinking a provider: two removals cannot both pass.
  return withTransaction(async (client) => {
    await lockPhiAccountForSignInRemoval(client, session.userId);
    const factors = await listUserAuthFactors(session.userId, session.siteId, client);
    const passkeys = await listUserPasskeys(session.userId, session.siteId, client);
    const identities = await listUserAuthIdentities(session.userId, client);
    const passkeyHosts = new Map(passkeys.map((passkey) => [passkey.id, passkey.rpId]));
    const emailCodeOn = enabledSecondFactorMethodKeys(settings.methods).includes("email-otp");
    const removable = factors.flatMap((entry): RemovableFactor[] => {
      const confirmed = Boolean(entry.confirmedAt);
      if (entry.type === PHI_AUTH_FACTOR_TYPES.totp) {
        return [{ id: entry.id, kind: "totp", confirmed, usable: confirmed }];
      }
      if (entry.type === PHI_AUTH_FACTOR_TYPES.passkey) {
        return [{ id: entry.id, kind: "passkey", confirmed: true, usable: passkeyHosts.get(entry.id) === relyingParty.rpId }];
      }
      return entry.type === PHI_AUTH_FACTOR_TYPES.emailCode
        ? [{ id: entry.id, kind: "email-otp", confirmed, usable: emailCodeOn }]
        : [];
    });
    const factor = removable.find((entry) => entry.id === factorId);
    if (!factor) {
      return NextResponse.json({ error: "Authentication factor not found." }, { status: 404 });
    }
    const primaryEnabled = (methodKey: string) =>
      pickSiteAuthMethod(settings.methods, methodKey, "primary")?.enabled === true;
    const refusal = decideFactorRemoval({
      factor,
      factors: removable,
      requirement: settings.policy
        ? readPhiFactorDemand(settings.policy.factorPolicy, session.coreRoleFlags).requirement
        : null,
      otherSignInMethod: Boolean(user?.passwordHash && primaryEnabled("password")) ||
        identities.some((identity) => primaryEnabled(identity.providerKey)),
    });
    if (refusal) {
      return NextResponse.json({ code: refusal, error: REFUSALS[refusal] }, { status: 409 });
    }
    const removed = await deleteUserAuthFactor({
      factorId,
      userId: session.userId,
      siteId: session.siteId,
    }, client);
    return NextResponse.json({ ok: removed });
  });
}
