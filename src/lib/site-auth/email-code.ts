import "server-only";

import { NextResponse, type NextRequest } from "next/server";

import {
  countAuthEmailCodeTry,
  deleteAuthEmailCode,
  lockAuthEmailCodeSlot,
  markAuthEmailCodeSendFailed,
  openAuthEmailCode,
  PHI_AUTH_EMAIL_CODE_ATTEMPTS,
  PHI_AUTH_EMAIL_CODE_PURPOSES,
  readAuthEmailCode,
  replaceAuthEmailCode,
  sealAuthEmailCode,
  type PhiAuthEmailCode,
  type PhiAuthEmailCodePurpose,
} from "@/db/auth-email-codes";
import { getSiteRuntimeConfig } from "@/db/sites";
import { getUserAccountById } from "@/db/user-accounts";
import { FACTOR_CHALLENGE_TTL_SECONDS, resolveSignedInLocale } from "@/lib/auth";
import { withTransaction } from "@/lib/db";
import { createPhiEmailCode, isSamePhiEmailCode } from "@/lib/email-code-digits";
import { logRuntimeEvent } from "@/lib/log";
import { attemptPhiNotificationNow } from "@/lib/notifications/deliver";
import { notifyPhiPerson } from "@/lib/notifications/enqueue";
import { checkRateLimit } from "@/lib/rate-limit";
import {
  checkAuthAddressLimit,
  noticeEmailCodeLimit,
  tooManyAttemptsResponse,
} from "@/lib/site-auth/attempt-limit";
import { EMAIL_CODE_NOT_AVAILABLE_RESPONSE } from "@/lib/site-auth/contracts";

/*
 * E-mail codes (AUTHENTICATION.md, "Email codes"): six digits, sent to the account's primary address, bound
 * to the one session and purpose that asked, one use.
 */

export const PHI_EMAIL_CODE_TTL_SECONDS = 10 * 60;
export const PHI_EMAIL_CODE_RESEND_SECONDS = 60;
/** How long a send counts as still running: a second request then waits for it instead of sending again. */
export const PHI_EMAIL_CODE_IN_FLIGHT_SECONDS = 30;
export const PHI_EMAIL_CODE_MAILS_PER_HOUR = 5;
const SENDS_PER_MINUTE_PER_ADDRESS = 10;

type Site = { id: number; key: string; defaultLocale: string };
type Session = {
  id: string;
  siteId: number;
  userId: number;
  authenticatedAt: string | null;
};

const EXPIRED_RESPONSE = {
  code: "email_code_expired",
  error: "This code is no longer valid. Ask for a new one.",
} as const;

const REFUSED_RESPONSE = { code: "email_code_refused", error: "The code is not correct." } as const;

/** The first character of the address and its domain: enough to know which mailbox to look in. */
export function maskPhiEmailAddress(address: string) {
  const at = address.lastIndexOf("@");
  return `${address.slice(0, 1)}…${address.slice(at)}`;
}

function answer(address: string, code: PhiAuthEmailCode, resendAfter: number) {
  return NextResponse.json({
    sentTo: maskPhiEmailAddress(address),
    expiresAt: code.expiresAt.toISOString(),
    resendAfter,
  });
}

function isLive(code: PhiAuthEmailCode, address: string) {
  return !code.expired &&
    code.attempts < PHI_AUTH_EMAIL_CODE_ATTEMPTS &&
    (code.sent || code.ageSeconds < PHI_EMAIL_CODE_IN_FLIGHT_SECONDS) &&
    openAuthEmailCode(code.payload).address === address;
}

/**
 * Makes sure the session has a live code for this purpose and answers `{ sentTo, expiresAt, resendAfter }`,
 * else the refusal. Without `resend` a live code is answered as it is, without a second mail. With
 * `onlyExisting` nothing is made where the session has no unexpired code of this purpose: that row is what
 * says an enrollment was started with proof.
 */
export async function sendPhiEmailCode(input: {
  request: NextRequest;
  site: Site;
  session: Session;
  purpose: PhiAuthEmailCodePurpose;
  resend: boolean;
  onlyExisting?: boolean;
}) {
  const { request, site, session, purpose } = input;
  const user = await getUserAccountById(session.userId);
  if (!user) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const address = user.emailNormalized;
  // A code of a sign-in lapses with the challenge it answers.
  const notAfter = purpose === PHI_AUTH_EMAIL_CODE_PURPOSES.signIn && session.authenticatedAt
    ? new Date(new Date(session.authenticatedAt).getTime() + FACTOR_CHALLENGE_TTL_SECONDS * 1000)
    : null;

  const refused = (response: NextResponse) => ({ response, made: null });
  // One at a time per session and purpose: two requests of one page send one mail.
  const slot = await withTransaction<{ response: NextResponse; made: null } | { response: null; made: PhiAuthEmailCode }>(async (client) => {
    await lockAuthEmailCodeSlot(client, session.id, purpose);
    const current = await readAuthEmailCode(session.id, purpose, client);
    if (input.onlyExisting && (!current || current.expired)) {
      return refused(NextResponse.json(EMAIL_CODE_NOT_AVAILABLE_RESPONSE, { status: 409 }));
    }
    if (current && !input.resend && isLive(current, address)) {
      const wait = current.sentAgeSeconds === null
        ? PHI_EMAIL_CODE_RESEND_SECONDS
        : Math.max(0, Math.ceil(PHI_EMAIL_CODE_RESEND_SECONDS - current.sentAgeSeconds));
      return refused(answer(address, current, wait));
    }
    // A mail still being sent is waited for like one sent: no second one beside it.
    if (current && !current.sent && current.ageSeconds < PHI_EMAIL_CODE_IN_FLIGHT_SECONDS) {
      return refused(tooManyAttemptsResponse(
        Math.ceil(PHI_EMAIL_CODE_IN_FLIGHT_SECONDS - Math.max(0, current.ageSeconds)),
      ));
    }
    if (current && current.sentAgeSeconds !== null && current.sentAgeSeconds < PHI_EMAIL_CODE_RESEND_SECONDS) {
      return refused(tooManyAttemptsResponse(Math.ceil(PHI_EMAIL_CODE_RESEND_SECONDS - current.sentAgeSeconds)));
    }
    if (notAfter && notAfter.getTime() - Date.now() < 2_000) {
      return refused(NextResponse.json(EMAIL_CODE_NOT_AVAILABLE_RESPONSE, { status: 409 }));
    }
    const fromAddress = await checkAuthAddressLimit(request, "email-code-send", SENDS_PER_MINUTE_PER_ADDRESS);
    if (fromAddress !== null) {
      return refused(tooManyAttemptsResponse(fromAddress));
    }
    const hourly = await checkRateLimit(
      `auth-attempt:email-code:${session.siteId}:${session.userId}`,
      PHI_EMAIL_CODE_MAILS_PER_HOUR,
      3_600_000,
    );
    if (hourly !== null) {
      await noticeEmailCodeLimit(session);
      return refused(tooManyAttemptsResponse(hourly));
    }
    const code = createPhiEmailCode();
    return {
      response: null,
      made: await replaceAuthEmailCode(client, {
        sessionId: session.id,
        purpose,
        payload: sealAuthEmailCode({ code, address }),
        ttlSeconds: PHI_EMAIL_CODE_TTL_SECONDS,
        notAfter,
      }),
    };
  });
  if (slot.response) return slot.response;

  const runtimeConfig = await getSiteRuntimeConfig(site.id);
  const defaultLocale = runtimeConfig?.defaultLocale ?? site.defaultLocale;
  const notificationId = await notifyPhiPerson({
    siteId: site.id,
    occasion: purpose === PHI_AUTH_EMAIL_CODE_PURPOSES.signIn ? "sign_in_code" : "confirmation_code",
    recipient: {
      userId: session.userId,
      locale: resolveSignedInLocale(request, {
        user,
        defaultLocale,
        availableLocales: runtimeConfig?.availableLocales.map((option) => option.code) ?? [defaultLocale],
      }),
    },
    // The id, never the code: the outbox holds its parameters in plain text.
    params: { emailCodeId: slot.made.id },
    immediate: false,
  });
  const outcome = notificationId ? await attemptPhiNotificationNow(notificationId) : null;
  const logContext = {
    siteKey: site.key,
    userId: session.userId,
    targetType: "session",
    targetId: session.id,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { purpose, notificationId },
  };
  if (outcome !== "sent") {
    await markAuthEmailCodeSendFailed(slot.made.id, PHI_EMAIL_CODE_IN_FLIGHT_SECONDS);
    logRuntimeEvent("warn", "auth.email_code.send_failed", {
      message: "An email code could not be sent.",
      ...logContext,
    });
    return NextResponse.json(
      { code: "email_code_not_sent", error: "The code could not be sent. Try again in a moment." },
      { status: 503 },
    );
  }
  logRuntimeEvent("info", "auth.email_code.sent", { message: "An email code was sent.", ...logContext });
  return answer(address, slot.made, PHI_EMAIL_CODE_RESEND_SECONDS);
}

/**
 * Judges a typed code against the session's live one. A matching code is not spent here: the caller does
 * that with what the code allows, and only one request can (`deleteAuthEmailCode`).
 */
export async function checkPhiEmailCode(input: {
  session: Session;
  purpose: PhiAuthEmailCodePurpose;
  code: unknown;
}): Promise<{ ok: true; codeId: string } | { ok: false; response: NextResponse }> {
  const { session, purpose } = input;
  const refuse = (body: typeof REFUSED_RESPONSE | typeof EXPIRED_RESPONSE) => {
    logRuntimeEvent("warn", "auth.email_code.refused", {
      message: "An email code was refused.",
      userId: session.userId,
      targetType: "session",
      targetId: session.id,
      meta: { siteId: session.siteId, purpose, reason: body.code },
    });
    return { ok: false as const, response: NextResponse.json(body, { status: 400 }) };
  };
  const current = await countAuthEmailCodeTry(session.id, purpose);
  if (!current) return refuse(EXPIRED_RESPONSE);
  const stored = openAuthEmailCode(current.payload);
  const user = await getUserAccountById(session.userId);
  if (user?.emailNormalized !== stored.address) {
    // The address changed since: the code went to a mailbox that is not the account's any more.
    await deleteAuthEmailCode(current.id);
    return refuse(EXPIRED_RESPONSE);
  }
  if (!isSamePhiEmailCode(input.code, stored.code)) {
    return refuse(REFUSED_RESPONSE);
  }
  return { ok: true, codeId: current.id };
}

/** The answer to a matching code another request spent first. */
export function phiEmailCodeSpentResponse() {
  return NextResponse.json(EXPIRED_RESPONSE, { status: 400 });
}
