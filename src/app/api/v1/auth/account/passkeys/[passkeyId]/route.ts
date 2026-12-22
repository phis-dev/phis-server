import { NextRequest, NextResponse } from "next/server";

import { renameUserPasskey } from "@/db/user-passkeys";
import { toPhiRecord } from "@/lib/helpers/record";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { normalizePasskeyLabel, serializePasskey } from "@/lib/site-auth/passkeys";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ passkeyId: string }> };

/**
 * Renames one of the account's own passkeys: `{ label }`, 1-128 characters after trimming. Answers
 * `{ passkey }` as `GET account/passkeys` lists it. Removal is `DELETE account/factors/:id`.
 */
export async function PATCH(request: NextRequest, context: Context) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const body = toPhiRecord(await request.json().catch(() => null));
  const label = normalizePasskeyLabel(body.label);
  if (!label) {
    return NextResponse.json({ error: "label must be 1 to 128 characters." }, { status: 400 });
  }
  const passkey = await renameUserPasskey({
    factorId: (await context.params).passkeyId,
    userId: session.userId,
    siteId: session.siteId,
    label,
  });
  if (!passkey) {
    return NextResponse.json({ error: "Passkey not found." }, { status: 404 });
  }
  return NextResponse.json({
    passkey: serializePasskey(passkey, resolvePasskeyRelyingParty(site.publicBaseUrl)),
  });
}
