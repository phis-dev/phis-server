import { NextRequest, NextResponse } from "next/server";

import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { PasskeyError, passkeyErrorResponse } from "@/lib/site-auth/passkey-responses";
import { createPasskeyAuthenticationOptions } from "@/lib/site-auth/passkeys";

export const dynamic = "force-dynamic";

/**
 * The passkey challenge for the proof before a factor is added (`factor: { method: "passkey", response }`
 * on `passkeys/register/options`, `workflow/totp/enroll` and `recovery-codes/regenerate`), as
 * `tokens/options` for a token: no body, answers `{ options }`, good once within five minutes. Refused
 * with `code` `no_passkey` where the account has no passkey for this host.
 */
export async function POST(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request, {
    allowIncomplete: true,
    allowPasswordChangeRequired: true,
  });
  if (error) return error;
  if (session.authState === PHI_AUTH_SESSION_STATES.factorChallengeRequired) {
    return NextResponse.json({ error: "Proof is not available in this workflow." }, { status: 409 });
  }
  try {
    const options = await createPasskeyAuthenticationOptions({ site, ceremony: "second-factor", session });
    return NextResponse.json({ options });
  } catch (error) {
    if (!(error instanceof PasskeyError)) throw error;
    return passkeyErrorResponse(error);
  }
}
