import "server-only";

import { readPhiClientIp } from "@/lib/helpers/request";
import { checkRateLimit } from "@/lib/rate-limit";

/*
 * Every accepted submission of a public form sends a mail, so it is counted twice: per e-mail address and
 * per client address where a trusted proxy names one. Either alone is easy to vary; a script that passes
 * the honeypot and the timing window still sends at most this many an hour from one place or under one
 * name.
 */
const SUBMISSIONS_PER_HOUR = 5;
const WINDOW_MS = 3_600_000;

/** Seconds until the form takes another submission, or null when this one is within the limit. */
export async function checkFormSubmissionLimit(
  request: { headers: Headers },
  form: "contact" | "register",
  siteId: number,
  email: string,
) {
  const address = readPhiClientIp(request);
  const keys = [
    `${form}:${siteId}:email:${email.toLowerCase()}`,
    ...(address ? [`${form}:${siteId}:address:${address}`] : []),
  ];
  let retryAfter: number | null = null;
  for (const key of keys) {
    const answer = await checkRateLimit(key, SUBMISSIONS_PER_HOUR, WINDOW_MS);
    if (answer !== null && (retryAfter === null || answer > retryAfter)) {
      retryAfter = answer;
    }
  }
  return retryAfter;
}
