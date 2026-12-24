import { NextRequest, NextResponse } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { checkAuthAttemptLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { requireCsrfCheckedSite } from "@/lib/site-auth/authenticated-site-user";
import { acceptPhiGroupInvitation, readPhiGroupInvitationToken } from "@/lib/team-invitations";

export const dynamic = "force-dynamic";

/**
 * Accepts a group invitation (`PhiGroupInvitationAcceptInput` `{ token }`), from the site UI's page the mail
 * links to. Answers `PhiGroupInvitationAcceptAnswer`: `{ outcome: "joined", groupId }` where the person is in
 * the group now. For a Team a new address became a Staff account (its password is set through the reset mail
 * sent with it) or an existing Staff account joined, and `{ outcome: "requested" }` says that an existing
 * account that is not Staff waits for the Site's Maintainer or Admin. For a Company or a Project the account
 * with the address is a member at once; without an account on this Site the answer is `409 account_required`
 * and the invitation stays open. No session is made either way. A refusal answers `{ ok: false, code, error }`:
 * `400 invalid_token`, `404 invitation_unknown`, `410 invitation_expired`,
 * `409 invitation_used | invitation_revoked | group_retired | account_required`.
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) return guardError;
  const checked = await requireCsrfCheckedSite(request);
  if (!checked.ok) return checked.response;
  const { site } = checked;
  const body = await request.json().catch(() => null) as { token?: unknown } | null;
  const token = readPhiGroupInvitationToken(body?.token);
  if (!token) return NextResponse.json({ ok: false, code: "invalid_token", error: "invalid_token" }, { status: 400 });
  // Guessing a token is hopeless; this bounds one link asked in a loop (an account is made on the first ask).
  const retryAfter = await checkAuthAttemptLimit([`team-invitation:${site.id}:${token.slice(0, 16)}`]);
  if (retryAfter !== null) return tooManyAttemptsResponse(retryAfter);
  const result = await acceptPhiGroupInvitation({ site, token });
  // `code` is what the site UI's form maps; `error` the same word, as the other refusals answer it.
  if (!result.ok) return NextResponse.json({ ok: false, code: result.error, error: result.error }, { status: result.status });
  return NextResponse.json(result.answer);
}
