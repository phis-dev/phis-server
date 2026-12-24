import "server-only";

import { NextResponse, type NextRequest } from "next/server";

import { getUserAccountById } from "@/db/user-accounts";
import { listStepUpFactors, PHI_AUTH_FACTOR_TYPES, verifyConfirmedTotpFactor } from "@/db/user-auth-factors";
import type { getSessionFromRequest } from "@/db/user-sessions";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { isPhiRecord } from "@/lib/helpers/record";
import { normalizeString, readPhiBoundedJson, refusePhiBodyTooLarge } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { verifyPasswordHash } from "@/lib/password";
import { pendingSessionMayEnrollFactor } from "@/lib/site-auth/assurance";
import { checkAuthAttemptLimit, checkSecondFactorAttemptLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { PasskeyError, verifyPasskeyAuthentication } from "@/lib/site-auth/passkeys";

/*
 * Proof before a factor is added (AUTHENTICATION.md, "Adding a factor needs proof"). Whoever holds a
 * stolen session could otherwise register a passkey or an authenticator app of their own, sign in with it
 * and pass every check that asks for a factor older than the session.
 */

/**
 * How young a sign-in has to be where nothing else can be asked: a provider sign-in of an account without
 * password and factor, and a sign-in that waits to enroll the second factor its Site requires.
 */
export const PHI_ENROLLMENT_FRESH_SIGN_IN_SECONDS = 10 * 60;

/** A password or one factor answer. */
const PROOF_BODY_MAX_BYTES = 64 * 1024;

const PROVIDER_METHOD_KEYS: readonly string[] = ["google", "apple", "github", "microsoft"];

export type PhiEnrollmentProofMethod = "password" | "totp" | "passkey";

type Proof =
  | { kind: "password"; password: string }
  | { kind: "totp"; code: string }
  | { kind: "passkey"; response: Record<string, unknown> };

type Site = Parameters<typeof verifyPasskeyAuthentication>[0]["site"] & { key: string };
type Session = NonNullable<Awaited<ReturnType<typeof getSessionFromRequest>>>;

const only = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

/** `{}` or nothing: null. `{ password }` or `{ factor }`, as `POST account/tokens` takes it. Else invalid. */
function readProof(value: unknown): Proof | null | "invalid" {
  if (value === null || value === undefined) return null;
  if (!isPhiRecord(value) || !only(value, ["password", "factor"])) return "invalid";
  if (value.password !== undefined) {
    const password = typeof value.password === "string" ? normalizeString(value.password) : "";
    return password && value.factor === undefined ? { kind: "password", password } : "invalid";
  }
  const factor = value.factor;
  if (factor === undefined) return null;
  if (!isPhiRecord(factor)) return "invalid";
  if (factor.method === "totp") {
    return only(factor, ["method", "code"]) && typeof factor.code === "string"
      ? { kind: "totp", code: factor.code }
      : "invalid";
  }
  if (factor.method === "passkey") {
    return only(factor, ["method", "response"]) && isPhiRecord(factor.response)
      ? { kind: "passkey", response: factor.response }
      : "invalid";
  }
  return "invalid";
}

function refusal(code: string, status: number, error: string, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ code, error, ...extra }, { status });
}

function isFresh(createdAt: string | null) {
  return createdAt !== null && Date.parse(createdAt) + PHI_ENROLLMENT_FRESH_SIGN_IN_SECONDS * 1000 > Date.now();
}

/**
 * Null where the session may add a factor now, else the refusal to answer with. Reads the request's body,
 * which holds the proof and nothing else.
 *
 * Nothing is asked of a sign-in that is enrolling its first required factor: it never was a finished
 * session (`assuranceLevel` 0, which a finished one sent back by a changed policy is not), is young, and
 * the account has no factor it could be asked for. Everybody else gives the password -- one they set
 * themselves, not the random or flagged one of `MustChangePassword` -- or an existing factor of this Site.
 * An account with neither proves itself by a provider sign-in of a moment ago.
 */
export async function refusePhiEnrollmentWithoutProof(request: NextRequest, site: Site, session: Session) {
  if (
    session.authState === PHI_AUTH_SESSION_STATES.factorEnrollmentRequired &&
    session.assuranceLevel === 0 &&
    isFresh(session.createdAt) &&
    await pendingSessionMayEnrollFactor(session)
  ) {
    return null;
  }
  const read = await readPhiBoundedJson(request, PROOF_BODY_MAX_BYTES);
  if (read.tooLarge) return refusePhiBodyTooLarge();
  const proof = readProof(read.value);
  if (proof === "invalid") {
    return refusal("invalid_proof", 400, "Send `password` or `factor`, and nothing else.");
  }

  const [user, allFactors] = await Promise.all([
    getUserAccountById(session.userId),
    listStepUpFactors({ userId: session.userId, siteId: site.id, sessionId: session.id }),
  ]);
  if (!user) return refusal("unauthorized", 401, "Authentication required.");
  const mustChange = (user.flags & PhiUserAccountFlag.MustChangePassword) !== 0;
  const passwordHash = mustChange ? null : user.passwordHash;
  const rpId = resolvePasskeyRelyingParty(site.publicBaseUrl).rpId;
  const totp = allFactors.filter((factor) => factor.type === PHI_AUTH_FACTOR_TYPES.totp);
  const passkeys = allFactors.filter((factor) => factor.type === PHI_AUTH_FACTOR_TYPES.passkey && factor.rpId === rpId);
  const methods: PhiEnrollmentProofMethod[] = [
    ...(passwordHash ? ["password" as const] : []),
    ...(totp.length > 0 ? ["totp" as const] : []),
    ...(passkeys.length > 0 ? ["passkey" as const] : []),
  ];

  if (methods.length === 0) {
    if (session.authMethodKeys.some((key) => PROVIDER_METHOD_KEYS.includes(key)) && isFresh(session.createdAt)) {
      return null;
    }
    return mustChange && user.passwordHash
      ? refusal("password_change_required", 403, "Change your password first, then set this up.")
      : refusal("fresh_sign_in_required", 403, "Sign in again, then set this up right away.");
  }
  if (!proof || !methods.includes(proof.kind)) {
    return refusal("proof_required", 403, "Confirm with your password or a second factor first.", { methods });
  }

  const refused = (code: "password_refused" | "factor_refused", error: string) => {
    logRuntimeEvent("warn", "auth.enrollment.proof_refused", {
      siteKey: site.key,
      userId: session.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { proof: proof.kind },
    });
    return refusal(code, 401, error);
  };

  if (proof.kind === "password") {
    // One budget with the password and e-mail change, which check the same password.
    const retryAfter = await checkAuthAttemptLimit([`profile-password:${session.userId}`]);
    if (retryAfter !== null) return tooManyAttemptsResponse(retryAfter);
    return await verifyPasswordHash(passwordHash!, proof.password)
      ? null
      : refused("password_refused", "The password was not accepted.");
  }

  // The same budget as the sign-in's factor challenge.
  const retryAfter = await checkSecondFactorAttemptLimit(session, proof.kind);
  if (retryAfter !== null) return tooManyAttemptsResponse(retryAfter);
  if (proof.kind === "totp") {
    return await verifyConfirmedTotpFactor({ userId: session.userId, siteId: site.id, code: proof.code })
      ? null
      : refused("factor_refused", "The second factor was not accepted.");
  }
  try {
    await verifyPasskeyAuthentication({ site, ceremony: "second-factor", response: proof.response, session });
  } catch (error) {
    if (!(error instanceof PasskeyError)) throw error;
    return refused("factor_refused", "The second factor was not accepted.");
  }
  return null;
}
