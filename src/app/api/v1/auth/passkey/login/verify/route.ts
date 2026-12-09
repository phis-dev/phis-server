import { NextRequest, NextResponse } from "next/server";

import { getSiteRuntimeConfig } from "@/db/sites";
import { getUserAccountById } from "@/db/user-accounts";
import { getEffectiveUserSiteAuthorization, recordUserSiteLogin } from "@/db/user-site-memberships";
import {
  clearAreaCookie,
  createCsrfToken,
  readRequestIp,
  readRequestUserAgent,
  resolveSignedInLocale,
  setAreaCookie,
  setCsrfCookie,
  setDeviceCookie,
  setLocaleCookie,
  setSessionCookie,
  setThemeModeCookie,
  verifyCsrfRequest,
} from "@/lib/auth";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { toPhiRecord } from "@/lib/helpers/record";
import { logRuntimeEvent } from "@/lib/log";
import { beginSiteAuthenticationSession } from "@/lib/site-auth/assurance";
import { checkAuthAddressLimit, tooManyAttemptsResponse } from "@/lib/site-auth/attempt-limit";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import {
  PASSKEY_METHOD_DISABLED_RESPONSE,
  PasskeyError,
  passkeyErrorResponse,
  readSitePasskeyAvailability,
} from "@/lib/site-auth/passkey-responses";
import { verifyPasskeyAuthentication } from "@/lib/site-auth/passkeys";
import { readAuthWorkflowStateName } from "@/lib/site-auth/workflow";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";
import { isUserAccountEnabled, resolveUserThemeModeName } from "@/lib/user-flags";
import { resolvePhiUserArea } from "@/lib/user-area";

export const dynamic = "force-dynamic";

/**
 * Finishes a passwordless sign-in: `{ response }`, the browser's `AuthenticationResponseJSON`. The
 * passkey names the account; a passkey verified with user verification is a second factor of its own,
 * so the session is complete under any factor policy. Answers as `password/login` does --
 * `{ complete: true, area, next, user: { id, email, name } }` with the session cookies -- and refuses
 * with a `code`: `invalid_response`, `challenge_invalid`, `credential_unknown`, `relying_party_changed`,
 * `verification_failed` (400/409), `account_disabled` (403), `method_disabled` (403), and
 * `too_many_attempts` (429, `Retry-After`) past 10 attempts a minute from one client address.
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) return guardError;
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) return siteContext.error;
  const site = siteContext.site;
  if (!verifyCsrfRequest(request)) {
    return NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 });
  }
  // Per client address, not per Site: nobody is known yet, and a Site-wide key would lock out everyone.
  const retryAfter = await checkAuthAddressLimit(request, "passkey-login-verify");
  if (retryAfter !== null) {
    return tooManyAttemptsResponse(retryAfter);
  }
  if (!(await readSitePasskeyAvailability(site.id)).signIn) {
    return NextResponse.json(PASSKEY_METHOD_DISABLED_RESPONSE, { status: 403 });
  }
  const body = toPhiRecord(await request.json().catch(() => null));
  let verified;
  try {
    verified = await verifyPasskeyAuthentication({ site, ceremony: "sign-in", response: body.response });
  } catch (error) {
    if (!(error instanceof PasskeyError)) throw error;
    logRuntimeEvent("warn", "auth.passkey.login_failed", {
      message: "Passkey sign-in refused.",
      siteKey: site.key,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { reason: error.code, detail: error.detail ?? null },
    });
    return passkeyErrorResponse(error);
  }
  const [user, authorization] = await Promise.all([
    getUserAccountById(verified.userId),
    getEffectiveUserSiteAuthorization(verified.userId, site.id),
  ]);
  if (!user || !user.siteIds.includes(site.id) || !isUserAccountEnabled(user.flags) || !authorization.enabled) {
    logRuntimeEvent("warn", "auth.passkey.account_disabled", {
      message: "Passkey sign-in blocked for a disabled account.",
      siteKey: site.key,
      userId: verified.userId,
      method: request.method,
      path: request.nextUrl.pathname,
    });
    return NextResponse.json({ code: "account_disabled", error: "Account disabled." }, { status: 403 });
  }
  const session = await beginSiteAuthenticationSession({
    request,
    userId: user.id,
    siteId: site.id,
    coreRoleFlags: authorization.coreRoleFlags,
    authMethodKeys: ["passkey"],
    nextPath: verified.nextPath,
    ipAddress: readRequestIp(request),
    userAgent: readRequestUserAgent(request),
  });
  const complete = session.authState === PHI_AUTH_SESSION_STATES.complete;
  if (complete) {
    await recordUserSiteLogin(user.id, site.id);
  }
  const area = resolvePhiUserArea({
    authenticated: true,
    roleClaims: authorization.roleClaims,
    accountFlags: user.flags,
  });
  logRuntimeEvent("info", "auth.passkey.login_success", {
    message: "Passkey sign-in succeeded.",
    siteKey: site.key,
    userId: user.id,
    area,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { factorId: verified.factorId, sessionExpiresAt: session.expiresAt.toISOString() },
  });
  const runtime = await getSiteRuntimeConfig(site.id);
  const locale = resolveSignedInLocale(request, {
    user,
    defaultLocale: runtime?.defaultLocale ?? site.defaultLocale,
    availableLocales: runtime?.availableLocales.map((option) => option.code) ?? [site.defaultLocale],
  });
  const response = NextResponse.json({
    complete,
    next: verified.nextPath,
    ...(complete ? { area } : {
      workflow: {
        state: readAuthWorkflowStateName(session.authState),
        methodKeys: session.workflowMethodKeys,
        next: verified.nextPath,
      },
    }),
    user: { id: user.id, email: user.emailNormalized, name: user.emailNormalized },
  });
  setSessionCookie(response, session.id, session.secret, session.expiresAt);
  setDeviceCookie(response, session.deviceId);
  setCsrfCookie(response, createCsrfToken());
  if (complete) {
    setAreaCookie(response, area, session.expiresAt);
  } else {
    clearAreaCookie(response);
  }
  setLocaleCookie(response, locale, session.expiresAt);
  setThemeModeCookie(response, resolveUserThemeModeName(user.flags), session.expiresAt);
  return response;
}
