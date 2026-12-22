import "server-only";

import { NextResponse } from "next/server";

import { readPhiClientIp } from "@/lib/helpers/request";
import { checkRateLimit } from "@/lib/rate-limit";

/**
 * How many guesses a minute one subject gets at a credential.
 *
 * `/api/v1/auth/*` is reached with the Site's key, and a Site's key is exempt from the
 * per-address limit in `guardApiV1` -- rightly, because that limit measures a Site runtime, not the
 * person behind it. So nothing measured the person: a password, a TOTP code or a reset request could be
 * tried as fast as the wire allowed, and six digits at a hundred a second is an hour's work.
 *
 * Keyed on what is being guessed at rather than on where from. The address is added where a trusted
 * proxy hands one over, but it is never the only key: with no trusted hop there is no address, and a
 * limit that then shared one bucket among everybody would lock the Site's door for all of them at once.
 */
export const AUTH_ATTEMPTS_PER_MINUTE = 10;

export async function checkAuthAttemptLimit(
  request: { headers: Headers },
  keys: readonly string[],
  limit = AUTH_ATTEMPTS_PER_MINUTE,
) {
  const address = readPhiClientIp(request);
  const subjects = address ? [...keys, `${keys[0]}@${address}`] : [...keys];
  let retryAfter: number | null = null;
  for (const subject of subjects) {
    const answer = await checkRateLimit(`auth-attempt:${subject}`, limit);
    if (answer !== null && (retryAfter === null || answer > retryAfter)) {
      retryAfter = answer;
    }
  }
  return retryAfter;
}

export const SECOND_FACTOR_ATTEMPTS_PER_HOUR = 30;

/**
 * The second-factor challenge. Counted per account, because whoever has the password gets a fresh
 * session with every sign-in; a minute's window alone still adds up to thousands of codes a day, so an
 * hour's window stands beside it.
 */
export async function checkSecondFactorAttemptLimit(
  request: { headers: Headers },
  session: { id: string; siteId: number; userId: number },
) {
  const account = `verify:${session.siteId}:${session.userId}`;
  const retryAfter = await checkAuthAttemptLimit(request, [account, `verify:${session.id}`]);
  return retryAfter ?? checkRateLimit(`auth-attempt:hour:${account}`, SECOND_FACTOR_ATTEMPTS_PER_HOUR, 3_600_000);
}

export function tooManyAttemptsResponse(retryAfter: number) {
  return NextResponse.json(
    { code: "too_many_attempts", error: "Too many attempts. Try again later." },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  );
}

/**
 * New sets of recovery codes a minute, per session and per account. Nobody guesses here; the limit keeps a
 * script from rewriting a person's codes in a loop and the audit log from filling with it.
 */
export const RECOVERY_CODE_REGENERATIONS_PER_MINUTE = 5;

/** Passkey sign-in options a minute per client address: a login page asks for one on every load. */
export const PASSKEY_SIGN_IN_OPTIONS_PER_MINUTE = 30;

/**
 * A limit on one client address alone, for the doors nobody has to be anybody to knock at -- the
 * passwordless sign-in, where there is no account, session or Site-wide key that would not lock out
 * everybody else at once. Without a trusted address there is nothing to key on, and the request goes
 * through: one bucket for every unattributable caller would be a Site-wide key by another name.
 */
export async function checkAuthAddressLimit(
  request: { headers: Headers },
  subject: string,
  limit = AUTH_ATTEMPTS_PER_MINUTE,
) {
  const address = readPhiClientIp(request);
  return address ? checkRateLimit(`auth-attempt:${subject}@${address}`, limit) : null;
}
