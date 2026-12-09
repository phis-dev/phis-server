import { NextRequest, NextResponse } from "next/server";

import { verifyCsrfRequest } from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { toPhiRecord } from "@/lib/helpers/record";
import { checkAuthAddressLimit, PASSKEY_SIGN_IN_OPTIONS_PER_MINUTE, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { normalizeAuthNextPath } from "@/lib/site-auth/contracts";
import {
  PASSKEY_METHOD_DISABLED_RESPONSE,
  readSitePasskeyAvailability,
} from "@/lib/site-auth/passkey-responses";
import { createPasskeyAuthenticationOptions } from "@/lib/site-auth/passkeys";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

export const dynamic = "force-dynamic";

/**
 * Starts a passwordless sign-in with a passkey: `{ next? }`, the relative path to land on. Answers
 * `{ options }`, the `PublicKeyCredentialRequestOptionsJSON` for `navigator.credentials.get()` with no
 * `allowCredentials`, so the browser offers whatever passkey it holds for this host -- as a dialog, or
 * with `mediation: "conditional"` in the username field's autofill. Good for one `passkey/login/verify`
 * within five minutes. `403 method_disabled` while the Site does not offer passkey sign-in; `429
 * too_many_attempts` (with `Retry-After`) past 30 requests a minute from one client address.
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  // Per client address, not per Site: every visitor of the login page asks here.
  const retryAfter = await checkAuthAddressLimit(
    request,
    "passkey-login-options",
    PASSKEY_SIGN_IN_OPTIONS_PER_MINUTE,
  );
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }
  if (!(await readSitePasskeyAvailability(siteContext.site.id)).signIn) {
    return NextResponse.json(PASSKEY_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  const body = toPhiRecord(await request.json().catch(() => null));
  const options = await createPasskeyAuthenticationOptions({
    site: siteContext.site,
    ceremony: "sign-in",
    nextPath: normalizeAuthNextPath(body.next),
  });
  return NextResponse.json({ options });
}
