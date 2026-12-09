import "server-only";

import { NextResponse } from "next/server";

import { pickSiteAuthMethod, readSiteAuthSettings } from "@/db/site-auth";
import { PasskeyError, type PasskeyErrorCode } from "@/lib/site-auth/passkeys";

const PASSKEY_ERRORS: Record<PasskeyErrorCode, { status: number; error: string }> = {
  invalid_response: { status: 400, error: "The passkey response is malformed." },
  challenge_invalid: { status: 400, error: "The passkey request expired or was already used. Try again." },
  credential_unknown: { status: 400, error: "This passkey is not registered for this account." },
  credential_exists: { status: 409, error: "This passkey is already registered." },
  relying_party_changed: { status: 409, error: "This passkey was registered for another address of this site." },
  no_passkey: { status: 409, error: "This account has no passkey for this site." },
  verification_failed: { status: 400, error: "The passkey could not be verified." },
};

/** The answer to a passkey refusal: its status, `code` and a sentence that names nothing further. */
export function passkeyErrorResponse(error: PasskeyError) {
  const answer = PASSKEY_ERRORS[error.code];
  return NextResponse.json({ code: error.code, error: answer.error }, { status: answer.status });
}

export const PASSKEY_METHOD_DISABLED_RESPONSE = {
  code: "method_disabled",
  error: "Passkeys are not available on this site.",
} as const;

/**
 * Which passkey uses the Site has switched on: `signIn` (the `primary` stage) and `secondFactor`. A
 * disabled use fails closed on its routes, not only on its button.
 */
export async function readSitePasskeyAvailability(siteId: number) {
  const { methods } = await readSiteAuthSettings(siteId);
  return {
    signIn: pickSiteAuthMethod(methods, "passkey", "primary")?.enabled === true,
    secondFactor: pickSiteAuthMethod(methods, "passkey", "second-factor")?.enabled === true,
  };
}

export { PasskeyError };
