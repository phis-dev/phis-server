import { NextRequest, NextResponse } from "next/server";

import { listUserAuthIdentities, readSiteAuthSettings } from "@/db/site-auth";
import {
  listConfirmedSecondFactorMethodKeys,
  listUserAuthFactors,
  readRecoveryCodeStatus,
} from "@/db/user-auth-factors";
import { listLiveUserSessionsForSite } from "@/db/user-sessions";
import { enabledSecondFactorMethodKeys, usableSecondFactorMethodKeys } from "@/lib/site-auth/assurance";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { readPhiFactorDemand } from "@/lib/site-auth/contracts";

export const dynamic = "force-dynamic";

/**
 * The signed-in account's own security: what the factor policy asks of this account, its factors, linked identities and live sessions (neither revoked nor expired) -- the login history is for the Site Admin and the Site Maintainer, not the account.
 * `policy.factor` is `{ requirement, graceUntil }`: the requirement is the announced one while the date is
 * ahead. `secondFactorMethods` (`"totp"`, `"passkey"`, `"email-otp"`) are the second-factor methods the Site
 * has switched on; `signInFactorMethods` those the account's next sign-in asks (the e-mail code rests while
 * it has an authenticator app or a passkey).
 * `recoveryCodes` is `{ total, remaining, used: [{ position, usedAt }] }` -- the used codes by their
 * position in the set (1 to 10), in that order -- or `null` where the account has none; never the codes.
 */
export async function GET(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const [{ policy, methods }, factors, identities, sessions, recoveryCodes, enrolled] = await Promise.all([
    readSiteAuthSettings(site.id),
    listUserAuthFactors(session.userId, session.siteId),
    listUserAuthIdentities(session.userId),
    listLiveUserSessionsForSite(session.userId, session.siteId),
    readRecoveryCodeStatus(session.userId, session.siteId),
    listConfirmedSecondFactorMethodKeys(session.userId, session.siteId),
  ]);
  const demand = policy ? readPhiFactorDemand(policy.factorPolicy, session.coreRoleFlags) : null;
  const available = enabledSecondFactorMethodKeys(methods);
  return NextResponse.json({
    policy: { factor: { requirement: demand?.requirement ?? null, graceUntil: demand?.graceUntil ?? null } },
    secondFactorMethods: available,
    signInFactorMethods: usableSecondFactorMethodKeys(available, enrolled),
    factors: factors.filter((factor) => factor.type !== 3),
    identities,
    sessions,
    currentSessionId: session.id,
    // Codes kept from before the Site switched them off count for nothing while they are off.
    recoveryCodes: policy?.recoveryPolicy.recoveryCodes === false ? null : recoveryCodes,
  });
}
