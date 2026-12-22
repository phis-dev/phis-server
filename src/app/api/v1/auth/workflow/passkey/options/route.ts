import { NextRequest, NextResponse } from "next/server";

import { getSessionFromRequest } from "@/db/user-sessions";
import { resolveWorkflowMethodKeys } from "@/lib/site-auth/assurance";
import { requirePhisAuthRequest } from "@/lib/site-auth/auth-request";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import {
  PASSKEY_METHOD_DISABLED_RESPONSE,
  PasskeyError,
  passkeyErrorResponse,
} from "@/lib/site-auth/passkey-responses";
import { createPasskeyAuthenticationOptions } from "@/lib/site-auth/passkeys";

export const dynamic = "force-dynamic";

/**
 * The second-factor challenge with a passkey, for a sign-in that waits for it. No body. Answers
 * `{ options }`, the `PublicKeyCredentialRequestOptionsJSON` for `navigator.credentials.get()`, naming
 * the account's passkeys for this host; good for one `workflow/passkey/verify` within five minutes.
 */
export async function POST(request: NextRequest) {
  const { site, error } = await requirePhisAuthRequest(request);
  if (error) return error;
  const session = await getSessionFromRequest(request, site.id, {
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
      site,
      ceremony: "second-factor",
      session,
    });
    return NextResponse.json({ options });
  } catch (error) {
    if (!(error instanceof PasskeyError)) throw error;
    return passkeyErrorResponse(error);
  }
}
