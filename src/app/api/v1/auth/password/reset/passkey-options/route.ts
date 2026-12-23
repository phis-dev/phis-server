import { NextRequest, NextResponse } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { normalizeString } from "@/lib/helpers/request";
import { toPhiRecord } from "@/lib/helpers/record";
import { requireCsrfCheckedSite } from "@/lib/site-auth/authenticated-site-user";
import { readOpenPasswordResetToken } from "@/lib/site-auth/handlers/password-reset-token";
import { createPasskeyAuthenticationOptions } from "@/lib/site-auth/passkeys";
import { hasSiteResetPasskey } from "@/lib/site-auth/password-reset-proof";

export const dynamic = "force-dynamic";

/**
 * What a reset link's account has to do besides setting a password: `{ token }`, answering `{ options }` --
 * the `navigator.credentials.get()` options for one of the account's passkeys, whose response goes into
 * `password/reset/confirm` as `passkey`, or `null` where this Site holds no passkey of the account (whether
 * the link is then enough is `confirm`'s to say). Only the holder of an open link is answered; the token is
 * not spent.
 */
export async function POST(request: NextRequest) {
  const guarded = await guardApiV1(request, { token: "site" });
  if (guarded) return guarded;
  const checked = await requireCsrfCheckedSite(request);
  if (!checked.ok) return checked.response;
  const { site } = checked;
  const body = toPhiRecord(await request.json().catch(() => null));
  const opened = await readOpenPasswordResetToken(site.id, normalizeString(body.token));
  if (!opened.ok) return opened.response;
  const { userId } = opened.resetToken;
  const options = await hasSiteResetPasskey(site.id, userId)
    ? await createPasskeyAuthenticationOptions({ site, ceremony: "password-reset", userId })
    : null;
  return NextResponse.json({ options });
}
