import { NextRequest, NextResponse } from "next/server";
import type { PhiMemberTokenIssued, PhiMemberTokenListAnswer } from "@phis/contracts/member-token";

import {
  createPhiMemberTokenWithDb,
  listPhiMemberTokensWithDb,
  revokePhiMemberTokenWithDb,
} from "@/db/user-site-tokens.mts";
import { getPool, withTransaction } from "@/lib/db";
import { readPhiBoundedJson, refusePhiBodyTooLarge } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import {
  PHI_FACTOR_TOO_NEW_MESSAGE,
  phiMemberTokenAccountRefusal,
  requirePhiMemberTokenAccount,
} from "@/lib/member-token/account";
import { readPhiMemberTokenCreateInput } from "@/lib/member-token/input";
import { tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { verifyPhiStepUp } from "@/lib/site-auth/step-up";

export const dynamic = "force-dynamic";

/** A label, a few numbers and one factor answer. */
const TOKEN_BODY_MAX_BYTES = 64 * 1024;

/** One's own live tokens on this Site, and what one's roles give today (`PhiMemberTokenListAnswer`). */
export async function GET(request: NextRequest) {
  const { site, session, allowedScopeFlags, error } = await requirePhiMemberTokenAccount(request);
  if (error) return error;
  const tokens = await listPhiMemberTokensWithDb(getPool(), { siteId: site.id, userId: session.userId });
  return NextResponse.json({ tokens, allowedScopeFlags } satisfies PhiMemberTokenListAnswer);
}

/**
 * Issues a token (`PhiMemberTokenCreateInput`) for a factor given now, one enrolled before the session
 * began (`409 factor_too_new` otherwise). `201` with `PhiMemberTokenIssued`,
 * the only time the token is readable.
 */
export async function POST(request: NextRequest) {
  const { site, session, error } = await requirePhiMemberTokenAccount(request);
  if (error) return error;
  const read = await readPhiBoundedJson(request, TOKEN_BODY_MAX_BYTES);
  if (read.tooLarge) return refusePhiBodyTooLarge();
  const input = readPhiMemberTokenCreateInput(read.value);
  if (!input) {
    return phiMemberTokenAccountRefusal("invalid_token_input", 400, "label, scopeFlags, days and factor are required.");
  }
  const stepUp = await verifyPhiStepUp(site, session, input.factor);
  if (!stepUp.ok) {
    if (stepUp.reason === "too_many_attempts") return tooManyAttemptsResponse(stepUp.retryAfter);
    if (stepUp.reason === "factor_too_new") {
      return phiMemberTokenAccountRefusal("factor_too_new", 409, PHI_FACTOR_TOO_NEW_MESSAGE);
    }
    return stepUp.reason === "second_factor_required"
      ? phiMemberTokenAccountRefusal("second_factor_required", 409, "Set up an authenticator app or a passkey first.")
      : phiMemberTokenAccountRefusal("factor_refused", 401, "The second factor was not accepted.");
  }
  const created = await withTransaction((client) => createPhiMemberTokenWithDb(client, {
    userId: session.userId,
    siteId: site.id,
    label: input.label,
    scopeFlags: input.scopeFlags,
    flags: 0,
    days: input.days,
  }));
  if (!created.ok) {
    return created.reason === "too_many_tokens"
      ? phiMemberTokenAccountRefusal("too_many_tokens", 409, "Revoke a token before making another.")
      : phiMemberTokenAccountRefusal("staff_only", 403, "Member tokens are for staff of this Site.");
  }
  logRuntimeEvent("info", "auth.member_token.issued", {
    siteKey: site.key,
    userId: session.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { tokenId: created.view.id, scopeFlags: created.view.scopeFlags, expiresAt: created.view.expiresAt },
  });
  return NextResponse.json({ token: created.token, view: created.view } satisfies PhiMemberTokenIssued, { status: 201 });
}

/** Revokes one of one's own tokens (`?id=`); whoever lost the role may still take theirs back. */
export async function DELETE(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const id = request.nextUrl.searchParams.get("id")?.trim();
  if (!id) return NextResponse.json({ error: "id is required." }, { status: 400 });
  const revoked = await revokePhiMemberTokenWithDb(getPool(), { siteId: site.id, id, userId: session.userId });
  if (!revoked) return NextResponse.json({ error: "Token not found." }, { status: 404 });
  logRuntimeEvent("info", "auth.member_token.revoked", {
    siteKey: site.key,
    userId: session.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { tokenId: id },
  });
  return NextResponse.json({ ok: true });
}
