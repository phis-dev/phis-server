import { NextRequest, NextResponse } from "next/server";

import { hasAccountPasskey } from "@/db/user-auth-factors";
import { claimUserPasswordResetToken } from "@/db/user-password-reset-tokens";
import { revokeUserSessions } from "@/db/user-sessions";
import { updateUserAccountPasswordHash } from "@/db/user-accounts";
import { PhiUserAccountFlag } from "@/lib/constants/user-account-flags";
import { hashPassword } from "@/lib/password";
import { requireCsrfCheckedSite } from "@/lib/site-auth/authenticated-site-user";
import { getSiteAuthLimits } from "@/db/site-auth";
import { phiPasswordTooShortResponse } from "@/lib/site-auth/contracts";
import {
  isSitePasswordMethodEnabled,
  PASSWORD_METHOD_DISABLED_RESPONSE,
} from "@/lib/site-auth/password-method";
import { logRuntimeEvent } from "@/lib/log";
import { readOpenPasswordResetToken } from "@/lib/site-auth/handlers/password-reset-token";
import { PasskeyError, passkeyErrorResponse } from "@/lib/site-auth/passkey-responses";
import { verifyPasskeyAuthentication } from "@/lib/site-auth/passkeys";
import {
  canGiveResetProof,
  hasRecentResetProofSession,
  PASSWORD_RESET_PROOF_REQUIRED_RESPONSE,
  PASSWORD_RESET_PROOF_UNAVAILABLE_RESPONSE,
} from "@/lib/site-auth/password-reset-proof";
import { normalizeString } from "@/lib/helpers/request";

type ConfirmPayload = {
  token?: unknown;
  password?: unknown;
  confirmPassword?: unknown;
  /** The browser's `AuthenticationResponseJSON`, where the account proves itself with a passkey. */
  passkey?: unknown;
};

export async function POST(request: NextRequest) {
  const checked = await requireCsrfCheckedSite(request);
  if (!checked.ok) {
    return checked.response;
  }
  const { site } = checked;
  if (!await isSitePasswordMethodEnabled(site.id)) {
    return NextResponse.json(PASSWORD_METHOD_DISABLED_RESPONSE, { status: 403 });
  }

  let payload: ConfirmPayload = {};
  try {
    payload = (await request.json()) as ConfirmPayload;
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const token = normalizeString(payload.token);
  const password = normalizeString(payload.password);
  const confirmPassword = normalizeString(payload.confirmPassword);

  if (!password || !confirmPassword) {
    return NextResponse.json({ error: "Missing password fields." }, { status: 400 });
  }

  const { passwordMinLength } = await getSiteAuthLimits(site.id);
  if (password.length < passwordMinLength) {
    return NextResponse.json(phiPasswordTooShortResponse(passwordMinLength), { status: 400 });
  }

  if (password !== confirmPassword) {
    return NextResponse.json({ error: "Passwords do not match." }, { status: 400 });
  }

  const opened = await readOpenPasswordResetToken(site.id, token);
  if (!opened.ok) {
    return opened.response;
  }
  const { resetToken } = opened;

  // Asked before the token is taken, so a refused proof leaves the link good for another try.
  // A passkey on any Site asks for a proof here too, or the mailbox alone would reach the account through this one.
  if (await hasAccountPasskey(resetToken.userId)) {
    if (payload.passkey !== undefined && payload.passkey !== null) {
      try {
        await verifyPasskeyAuthentication({
          site,
          ceremony: "password-reset",
          response: payload.passkey,
          userId: resetToken.userId,
        });
      } catch (error) {
        if (!(error instanceof PasskeyError)) throw error;
        logRuntimeEvent("warn", "auth.password.reset.passkey_refused", {
          message: "Passkey proof for a password reset refused.",
          siteKey: site.key,
          userId: resetToken.userId,
          meta: { reason: error.code, detail: error.detail ?? null },
        });
        return passkeyErrorResponse(error);
      }
    } else if (!await hasRecentResetProofSession(request, site.id, resetToken.userId)) {
      return NextResponse.json(
        await canGiveResetProof(site.id, resetToken.userId)
          ? PASSWORD_RESET_PROOF_REQUIRED_RESPONSE
          : PASSWORD_RESET_PROOF_UNAVAILABLE_RESPONSE,
        { status: 403 },
      );
    }
  }

  // Hashed before the token is taken, so the slow part does not sit between the claim and the write.
  const passwordHash = await hashPassword(password);
  if (!await claimUserPasswordResetToken(resetToken.id)) {
    return NextResponse.json({ error: "Reset token already used." }, { status: 409 });
  }
  await updateUserAccountPasswordHash(resetToken.userId, passwordHash, {
    clearFlags: PhiUserAccountFlag.MustChangePassword,
  });
  await revokeUserSessions(resetToken.userId);

  return NextResponse.json({});
}
