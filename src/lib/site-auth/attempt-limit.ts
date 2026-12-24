import "server-only";

import { after, NextResponse } from "next/server";

import { readPhiClientIp } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { checkRateLimit } from "@/lib/rate-limit";

/**
 * How many guesses a minute one subject gets at a credential.
 *
 * `/api/v1/auth/*` is reached with the Site's key, and a Site's key is exempt from the
 * per-address limit in `guardApiV1` -- rightly, because that limit measures a Site runtime, not the
 * person behind it. So nothing measured the person: a password, a TOTP code or a reset request could be
 * tried as fast as the wire allowed, and six digits at a hundred a second is an hour's work.
 *
 * Keyed on what is being guessed at rather than on where from. A limit on where from is
 * `checkAuthAddressLimit`, which a door adds beside this one.
 */
export const AUTH_ATTEMPTS_PER_MINUTE = 10;

export async function checkAuthAttemptLimit(
  keys: readonly string[],
  limit = AUTH_ATTEMPTS_PER_MINUTE,
) {
  let retryAfter: number | null = null;
  for (const subject of keys) {
    const answer = await checkRateLimit(`auth-attempt:${subject}`, limit);
    if (answer !== null && (retryAfter === null || answer > retryAfter)) {
      retryAfter = answer;
    }
  }
  return retryAfter;
}

export const SECOND_FACTOR_ATTEMPTS_PER_HOUR = 30;

/**
 * The second-factor challenge. App, passkey and e-mail code share one budget, counted per account, because whoever has the password gets a fresh
 * session with every sign-in; a minute's window alone still adds up to thousands of codes a day, so an
 * hour's window stands beside it.
 *
 * Recovery codes are counted apart, so that whoever fills the budget of the other factors does not lock
 * the account holder out as well. An account at its hourly limit is told by mail, once an hour.
 */
export async function checkSecondFactorAttemptLimit(
  session: { id: string; siteId: number; userId: number },
  methodKey: "totp" | "passkey" | "email-otp" | "recovery-code",
) {
  const budget = methodKey === "recovery-code" ? "verify-recovery" : "verify";
  const account = `${budget}:${session.siteId}:${session.userId}`;
  const retryAfter = await checkAuthAttemptLimit([account, `${budget}:${session.id}`]);
  if (retryAfter !== null) {
    return retryAfter;
  }
  const hourly = await checkRateLimit(`auth-attempt:hour:${account}`, SECOND_FACTOR_ATTEMPTS_PER_HOUR, 3_600_000);
  if (hourly !== null) {
    await noticeLimit(session, "second_factor_limit");
  }
  return hourly;
}

async function noticeLimit(
  { siteId, userId }: { siteId: number; userId: number },
  occasion: "second_factor_limit" | "email_code_limit",
) {
  if (await checkRateLimit(`${occasion}-mail:${siteId}:${userId}`, 1, 3_600_000) !== null) {
    return;
  }
  // After the answer: the refusal does not wait for a mail server.
  after(async () => {
    try {
      const { notifyPhiPerson } = await import("@/lib/notifications/enqueue");
      await notifyPhiPerson({ siteId, occasion, recipient: { userId } });
    } catch (error) {
      logRuntimeEvent("error", "auth.second_factor.limit_notice_failed", {
        message: "The second-factor limit notice could not be queued.",
        userId,
        meta: { siteId, occasion },
        error,
      });
    }
  });
}

/** An account that asked for more e-mail codes than are sent in an hour is told so by mail, once an hour. */
export async function noticeEmailCodeLimit(session: { siteId: number; userId: number }) {
  await noticeLimit(session, "email_code_limit");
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

/** Password sign-ins a minute from one client address, across all accounts. */
export const PASSWORD_SIGN_INS_PER_MINUTE_PER_ADDRESS = 30;

/** Passkey sign-in options a minute per client address: a login page asks for one on every load. */
export const PASSKEY_SIGN_IN_OPTIONS_PER_MINUTE = 30;

/**
 * A limit on one client address alone, for the doors nobody has to be anybody to knock at -- the
 * password and passwordless sign-ins, where there is no account, session or Site-wide key that would not lock out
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
