import { NextRequest, NextResponse } from "next/server";

import { listUserAuthIdentities, readSiteAuthSettings } from "@/db/site-auth";
import { listUserAuthFactors, readRecoveryCodeStatus } from "@/db/user-auth-factors";
import { listLiveUserSessionsForSite } from "@/db/user-sessions";
import { enabledSecondFactorMethodKeys } from "@/lib/site-auth/assurance";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";

export const dynamic = "force-dynamic";

/**
 * The signed-in account's own security: the Site's factor policy, its factors, linked identities and live sessions (neither revoked nor expired) -- the login history is for the Site Admin and the Site Maintainer, not the account.
 * `secondFactorMethods` (`"totp"`, `"passkey"`) are the second-factor methods the Site has switched on, the
 * only ones a step-up accepts.
 * `recoveryCodes` is `{ total, remaining, used: [{ position, usedAt }] }` -- the used codes by their
 * position in the set (1 to 10), in that order -- or `null` where the account has none; never the codes.
 */
export async function GET(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const [{ policy, methods }, factors, identities, sessions, recoveryCodes] = await Promise.all([
    readSiteAuthSettings(site.id),
    listUserAuthFactors(session.userId, session.siteId),
    listUserAuthIdentities(session.userId),
    listLiveUserSessionsForSite(session.userId, session.siteId),
    readRecoveryCodeStatus(session.userId, session.siteId),
  ]);
  return NextResponse.json({
    policy: { factor: policy?.factorPolicy ?? null },
    secondFactorMethods: enabledSecondFactorMethodKeys(methods),
    factors: factors.filter((factor) => factor.type !== 3),
    identities,
    sessions,
    currentSessionId: session.id,
    // Codes kept from before the Site switched them off count for nothing while they are off.
    recoveryCodes: policy?.recoveryPolicy.recoveryCodes === false ? null : recoveryCodes,
  });
}
