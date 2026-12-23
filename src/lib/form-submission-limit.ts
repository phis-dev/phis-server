import "server-only";

import { readPhiClientIp } from "@/lib/helpers/request";
import { checkRateLimit } from "@/lib/rate-limit";

/*
 * Every accepted submission of a public form sends a mail, so it is counted twice: per e-mail address and
 * per client address where a trusted proxy names one. Either alone is easy to vary; a script that passes
 * the honeypot and the timing window still sends at most this many an hour from one place or under one
 * name.
 */
const SUBMISSIONS_PER_HOUR_PER_EMAIL = 5;
/** Registration allows more from one place: a whole office or school class may sit behind one address. */
const SUBMISSIONS_PER_HOUR_PER_ADDRESS = { contact: 5, register: 20 } as const;
const WINDOW_MS = 3_600_000;

/** Seconds until the form takes another submission, or null when this one is within the limit. */
export async function checkFormSubmissionLimit(
  request: { headers: Headers },
  form: "contact" | "register",
  siteId: number,
  email: string,
) {
  const address = readPhiClientIp(request);
  const budgets = [
    { key: `${form}:${siteId}:email:${email.toLowerCase()}`, limit: SUBMISSIONS_PER_HOUR_PER_EMAIL },
    ...(address
      ? [{ key: `${form}:${siteId}:address:${address}`, limit: SUBMISSIONS_PER_HOUR_PER_ADDRESS[form] }]
      : []),
  ];
  let retryAfter: number | null = null;
  for (const { key, limit } of budgets) {
    const answer = await checkRateLimit(key, limit, WINDOW_MS);
    if (answer !== null && (retryAfter === null || answer > retryAfter)) {
      retryAfter = answer;
    }
  }
  return retryAfter;
}
