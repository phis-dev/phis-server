import { NextRequest, NextResponse } from "next/server";

import { listUserPasskeys } from "@/db/user-passkeys";
import { getSessionFromRequest } from "@/db/user-sessions";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { serializePasskey } from "@/lib/site-auth/passkeys";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/**
 * The signed-in account's passkeys on this Site: `{ passkeys: [{ id, label, createdAt, lastUsedAt,
 * flags, transports }] }`, oldest first. `flags` are `PHI_PASSKEY_FLAGS`: 1 backup eligible, 2 backed up
 * (a synced passkey), 4 registered for a host the Site no longer answers on (it cannot sign in).
 */
export async function GET(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  const session = await getSessionFromRequest(request, siteContext.site.id);
  if (!session) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const relyingParty = resolvePasskeyRelyingParty(siteContext.site.publicBaseUrl);
  const passkeys = await listUserPasskeys(session.userId, session.siteId);
  return NextResponse.json({ passkeys: passkeys.map((passkey) => serializePasskey(passkey, relyingParty)) });
}
