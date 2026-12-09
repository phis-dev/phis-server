import { NextRequest, NextResponse } from "next/server";

import { listUserAuthIdentities, pickSiteAuthMethod, readSiteAuthSettings } from "@/db/site-auth";
import { getUserAccountById } from "@/db/user-accounts";
import { deleteUserAuthFactor, listUserAuthFactors, PHI_AUTH_FACTOR_TYPES } from "@/db/user-auth-factors";
import { listUserPasskeys } from "@/db/user-passkeys";
import { getSessionFromRequest } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { siteFactorPolicyRequiresSecondFactor } from "@/lib/site-auth/assurance";
import { decideFactorRemoval, type RemovableFactor } from "@/lib/site-auth/factor-removal";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ factorId: string }> };

const REFUSALS = {
  last_required_factor: "The Site requires a second factor; this is the last one.",
  last_sign_in_method: "This passkey is the last way to sign in to this account.",
} as const;

/**
 * Removes one of the account's own authenticator apps or passkeys. `409` with `code`
 * `last_required_factor` where the Site asks this person for a second factor and this is the last usable
 * one, and `last_sign_in_method` for the last passkey of an account with no password the Site accepts
 * and no linked provider it offers. An unfinished TOTP enrollment always goes. Answers `{ ok }`.
 */
export async function DELETE(request: NextRequest, context: Context) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  const session = await getSessionFromRequest(request, siteContext.site.id);
  if (!session) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const factorId = (await context.params).factorId;
  const [settings, factors, passkeys, user, identities] = await Promise.all([
    readSiteAuthSettings(session.siteId),
    listUserAuthFactors(session.userId, session.siteId),
    listUserPasskeys(session.userId, session.siteId),
    getUserAccountById(session.userId),
    listUserAuthIdentities(session.userId),
  ]);
  const relyingParty = resolvePasskeyRelyingParty(siteContext.site.publicBaseUrl);
  const passkeyHosts = new Map(passkeys.map((passkey) => [passkey.id, passkey.rpId]));
  const removable: RemovableFactor[] = factors
    .filter((entry) => entry.type === PHI_AUTH_FACTOR_TYPES.totp || entry.type === PHI_AUTH_FACTOR_TYPES.passkey)
    .map((entry) => entry.type === PHI_AUTH_FACTOR_TYPES.totp
      ? { id: entry.id, kind: "totp", confirmed: Boolean(entry.confirmedAt), usable: Boolean(entry.confirmedAt) }
      : { id: entry.id, kind: "passkey", confirmed: true, usable: passkeyHosts.get(entry.id) === relyingParty.rpId });
  const factor = removable.find((entry) => entry.id === factorId);
  if (!factor) {
    return NextResponse.json({ error: "Authentication factor not found." }, { status: 404 });
  }
  const primaryEnabled = (methodKey: string) =>
    pickSiteAuthMethod(settings.methods, methodKey, "primary")?.enabled === true;
  const refusal = decideFactorRemoval({
    factor,
    factors: removable,
    secondFactorRequired: settings.policy != null &&
      siteFactorPolicyRequiresSecondFactor(settings.policy.factorPolicy, session.coreRoleFlags),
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
  });
  return NextResponse.json({ ok: removed });
}
