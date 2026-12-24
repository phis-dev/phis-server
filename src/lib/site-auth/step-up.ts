import "server-only";

import { listStepUpFactors, PHI_AUTH_FACTOR_TYPES, verifyConfirmedTotpFactor } from "@/db/user-auth-factors";
import { isSecondFactorMethodEnabled } from "@/lib/site-auth/assurance";
import { checkSecondFactorAttemptLimit } from "@/lib/site-auth/attempt-limit";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { PasskeyError, verifyPasskeyAuthentication } from "@/lib/site-auth/passkeys";

/*
 * A second factor given again inside a finished session, for one act that outlives it (issuing a member
 * token). The sign-in workflow's routes verify a factor only for a session that waits for one. A recovery
 * code does not count: it stands in for a lost factor, not for the person at the keyboard. Neither does a
 * factor enrolled after the session began: whoever holds a stolen session could enrol their own.
 */

type StepUpSite = { id: number; publicBaseUrl: string };
type StepUpSession = { id: string; siteId: number; userId: number };

export type PhiStepUpFactor =
  | { method: "totp"; code: string }
  | { method: "passkey"; response: Record<string, unknown> };

export type PhiStepUpOutcome =
  | { ok: true }
  | { ok: false; reason: "second_factor_required" }
  | { ok: false; reason: "factor_too_new" }
  | { ok: false; reason: "factor_refused" }
  | { ok: false; reason: "too_many_attempts"; retryAfter: number };

/**
 * The person's factors of this kind the Site accepts as a second one, on its current address: the ids
 * enrolled before the session began and those enrolled since. `second_factor_required` without any,
 * `factor_too_new` where all of them are new.
 */
export async function readPhiStepUpFactors(site: StepUpSite, session: StepUpSession, method: "totp" | "passkey") {
  if (!(await isSecondFactorMethodEnabled(site.id, method))) {
    return { ok: false as const, reason: "second_factor_required" as const };
  }
  const type = PHI_AUTH_FACTOR_TYPES[method];
  const rpId = method === "passkey" ? resolvePasskeyRelyingParty(site.publicBaseUrl).rpId : null;
  const factors = (await listStepUpFactors({ userId: session.userId, siteId: site.id, sessionId: session.id }))
    .filter((factor) => factor.type === type && (rpId === null || factor.rpId === rpId));
  if (factors.length === 0) return { ok: false as const, reason: "second_factor_required" as const };
  const older = factors.filter((factor) => factor.predatesSession).map((factor) => factor.id);
  if (older.length === 0) return { ok: false as const, reason: "factor_too_new" as const };
  const newer = factors.filter((factor) => !factor.predatesSession).map((factor) => factor.id);
  return { ok: true as const, older, newer };
}

export async function verifyPhiStepUp(
  site: StepUpSite & Parameters<typeof verifyPasskeyAuthentication>[0]["site"],
  session: StepUpSession,
  factor: PhiStepUpFactor,
): Promise<PhiStepUpOutcome> {
  const enrolled = await readPhiStepUpFactors(site, session, factor.method);
  if (!enrolled.ok) return enrolled;
  // The same budget as the sign-in's factor challenge.
  const retryAfter = await checkSecondFactorAttemptLimit(session, factor.method);
  if (retryAfter !== null) {
    return { ok: false, reason: "too_many_attempts", retryAfter };
  }
  if (factor.method === "totp") {
    const given = { userId: session.userId, siteId: site.id, code: factor.code };
    if (await verifyConfirmedTotpFactor({ ...given, factorIds: enrolled.older })) return { ok: true };
    // The code of an app enrolled in this session is named as such, not as a wrong code.
    const tooNew = enrolled.newer.length > 0 &&
      await verifyConfirmedTotpFactor({ ...given, factorIds: enrolled.newer });
    return { ok: false, reason: tooNew ? "factor_too_new" : "factor_refused" };
  }
  try {
    const verified = await verifyPasskeyAuthentication({ site, ceremony: "second-factor", response: factor.response, session });
    if (!enrolled.older.includes(verified.factorId)) return { ok: false, reason: "factor_too_new" };
  } catch (error) {
    if (!(error instanceof PasskeyError)) throw error;
    return { ok: false, reason: "factor_refused" };
  }
  return { ok: true };
}
