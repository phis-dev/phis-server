import { NextRequest, NextResponse } from "next/server";

import { listUserPasskeys } from "@/db/user-passkeys";
import { requirePhisAuthSession } from "@/lib/site-auth/auth-request";
import { resolvePasskeyRelyingParty } from "@/lib/site-auth/passkey-scope";
import { serializePasskey } from "@/lib/site-auth/passkeys";

export const dynamic = "force-dynamic";

/**
 * The signed-in account's passkeys on this Site: `{ passkeys: [{ id, label, createdAt, lastUsedAt,
 * flags, transports }] }`, oldest first. `flags` are `PHI_PASSKEY_FLAGS`: 1 backup eligible, 2 backed up
 * (a synced passkey), 4 registered for a host the Site no longer answers on (it cannot sign in).
 */
export async function GET(request: NextRequest) {
  const { site, session, error } = await requirePhisAuthSession(request);
  if (error) return error;
  const relyingParty = resolvePasskeyRelyingParty(site.publicBaseUrl);
  const passkeys = await listUserPasskeys(session.userId, session.siteId);
  return NextResponse.json({ passkeys: passkeys.map((passkey) => serializePasskey(passkey, relyingParty)) });
}
