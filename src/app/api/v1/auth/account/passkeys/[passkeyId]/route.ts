import { NextRequest, NextResponse } from "next/server";

import { renameUserPasskey } from "@/db/user-passkeys";
import { getSessionFromRequest } from "@/db/user-sessions";
import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { toPhiRecord } from "@/lib/helpers/record";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { normalizePasskeyLabel, serializePasskey } from "@/lib/site-auth/passkeys";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ passkeyId: string }> };

/**
 * Renames one of the account's own passkeys: `{ label }`, 1-128 characters after trimming. Answers
 * `{ passkey }` as `GET account/passkeys` lists it. Removal is `DELETE account/factors/:id`.
 */
export async function PATCH(request: NextRequest, context: Context) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  const session = await getSessionFromRequest(request, siteContext.site.id);
  if (!session) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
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
    passkey: serializePasskey(passkey, resolvePasskeyRelyingParty(siteContext.site.publicBaseUrl)),
  });
}
