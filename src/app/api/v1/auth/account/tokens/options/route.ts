import { NextRequest, NextResponse } from "next/server";

import {
  PHI_FACTOR_TOO_NEW_MESSAGE,
  phiMemberTokenAccountRefusal,
  requirePhiMemberTokenAccount,
} from "@/lib/member-token/account";
import { createPasskeyAuthenticationOptions } from "@/lib/site-auth/passkeys";
import { readPhiStepUpFactors } from "@/lib/site-auth/step-up";

export const dynamic = "force-dynamic";

/**
 * The passkey challenge for issuing a token, as `auth/workflow/passkey/options` for a sign-in: no body,
 * answers `{ options }`, good for one `POST auth/account/tokens` within five minutes. `409
 * second_factor_required` without a passkey here, `409 factor_too_new` where each was set up in this session.
 */
export async function POST(request: NextRequest) {
  const { site, session, error } = await requirePhiMemberTokenAccount(request);
  if (error) return error;
  const enrolled = await readPhiStepUpFactors(site, session, "passkey");
  if (!enrolled.ok) {
    return enrolled.reason === "factor_too_new"
      ? phiMemberTokenAccountRefusal("factor_too_new", 409, PHI_FACTOR_TOO_NEW_MESSAGE)
      : phiMemberTokenAccountRefusal("second_factor_required", 409, "Set up an authenticator app or a passkey first.");
  }
  const options = await createPasskeyAuthenticationOptions({ site, ceremony: "second-factor", session });
  return NextResponse.json({ options });
}
