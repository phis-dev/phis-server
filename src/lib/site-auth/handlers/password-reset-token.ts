import "server-only";

import { NextResponse } from "next/server";

import { getUserPasswordResetTokenByRawToken } from "@/db/user-password-reset-tokens";
import { hasExpiryPassed } from "@/lib/helpers/expiry";

/** The reset token a request carries, or the answer that says why it opens nothing. */
export async function readOpenPasswordResetToken(siteId: number, token: string) {
  const refuse = (error: string, status: number) =>
    ({ ok: false as const, response: NextResponse.json({ error }, { status }) });
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return refuse("Invalid reset token.", 400);
  }
  const resetToken = await getUserPasswordResetTokenByRawToken(siteId, token);
  if (!resetToken) {
    return refuse("Invalid reset token.", 404);
  }
  if (resetToken.consumedAt) {
    return refuse("Reset token already used.", 409);
  }
  if (hasExpiryPassed(resetToken.expiresAt)) {
    return refuse("Reset token expired.", 410);
  }
  return { ok: true as const, resetToken };
}
