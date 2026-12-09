import { NextRequest, NextResponse } from "next/server";

import { getUserAccountById } from "@/db/user-accounts";
import { getSessionFromRequest } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { resolveWorkflowMethodKeys } from "@/lib/site-auth/assurance";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import {
  PASSKEY_METHOD_DISABLED_RESPONSE,
  readSitePasskeyAvailability,
} from "@/lib/site-auth/passkey-responses";
import { createPasskeyRegistrationOptions } from "@/lib/site-auth/passkeys";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/**
 * Starts registering a passkey for the signed-in account, or for a sign-in that has to enroll a second
 * factor and may use a passkey for it. No body. Answers `{ options }`, the
 * `PublicKeyCredentialCreationOptionsJSON` for `navigator.credentials.create()`; its challenge is good
 * for one `register/verify` within five minutes.
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  const site = siteContext.site;
  const session = await getSessionFromRequest(request, site.id, { allowIncomplete: true });
  if (!session) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  if (session.authState === PHI_AUTH_SESSION_STATES.factorEnrollmentRequired) {
    const methodKeys = await resolveWorkflowMethodKeys(session);
    if (!methodKeys.includes("passkey")) {
      return NextResponse.json(PASSKEY_METHOD_DISABLED_RESPONSE, { status: 403 });
    }
  } else if (session.authState === PHI_AUTH_SESSION_STATES.complete) {
    const availability = await readSitePasskeyAvailability(site.id);
    if (!availability.signIn && !availability.secondFactor) {
      return NextResponse.json(PASSKEY_METHOD_DISABLED_RESPONSE, { status: 403 });
    }
  } else {
    return NextResponse.json({ error: "Passkey registration is not available in this workflow." }, { status: 409 });
  }
  const user = await getUserAccountById(session.userId);
  if (!user) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const options = await createPasskeyRegistrationOptions({
    site,
    session,
    userName: user.emailNormalized,
    userDisplayName: user.emailNormalized,
  });
  return NextResponse.json({ options });
}
