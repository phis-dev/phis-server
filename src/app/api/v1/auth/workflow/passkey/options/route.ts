import { NextRequest, NextResponse } from "next/server";

import { getSessionFromRequest } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { resolveWorkflowMethodKeys } from "@/lib/site-auth/assurance";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import {
  PASSKEY_METHOD_DISABLED_RESPONSE,
  PasskeyError,
  passkeyErrorResponse,
} from "@/lib/site-auth/passkey-responses";
import { createPasskeyAuthenticationOptions } from "@/lib/site-auth/passkeys";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/**
 * The second-factor challenge with a passkey, for a sign-in that waits for it. No body. Answers
 * `{ options }`, the `PublicKeyCredentialRequestOptionsJSON` for `navigator.credentials.get()`, naming
 * the account's passkeys for this host; good for one `workflow/passkey/verify` within five minutes.
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  const session = await getSessionFromRequest(request, siteContext.site.id, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (!session || session.authState !== PHI_AUTH_SESSION_STATES.factorChallengeRequired) {
    return NextResponse.json({ error: "Factor challenge required." }, { status: 409 });
  }
  if (!(await resolveWorkflowMethodKeys(session)).includes("passkey")) {
    return NextResponse.json(PASSKEY_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  try {
    const options = await createPasskeyAuthenticationOptions({
      site: siteContext.site,
      ceremony: "second-factor",
      session,
    });
    return NextResponse.json({ options });
  } catch (error) {
    if (!(error instanceof PasskeyError)) throw error;
    return passkeyErrorResponse(error);
  }
}
