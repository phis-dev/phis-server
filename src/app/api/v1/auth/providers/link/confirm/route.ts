import { NextRequest, NextResponse } from "next/server";

import { getSiteRuntimeConfig } from "@/db/sites";
import { recordUserSiteLogin } from "@/db/user-site-memberships";
import {
  AUTH_LINK_COOKIE_NAME,
  clearAuthLinkCookie,
  readRequestIp,
  readRequestUserAgent,
  resolveSignedInLocale,
} from "@/lib/auth";
import { normalizeString } from "@/lib/helpers/request";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { beginSiteAuthenticationSession } from "@/lib/site-auth/assurance";
import { requirePhisAuthRequest } from "@/lib/site-auth/auth-request";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { confirmExternalIdentityLink } from "@/lib/site-auth/identity-link-flow";
import { setSignInCookies } from "@/lib/site-auth/sign-in-cookies";
import { resolvePhiUserArea } from "@/lib/user-area";

export const dynamic = "force-dynamic";

function errorResponse(error: string, code: string, status: number) {
  const response = NextResponse.json({ error, code, returnToLogin: true }, { status });
  clearAuthLinkCookie(response);
  return response;
}

export async function POST(request: NextRequest) {
  const { site, error } = await requirePhisAuthRequest(request);
  if (error) return error;
  const token = request.cookies.get(AUTH_LINK_COOKIE_NAME)?.value?.trim() ?? "";
  const payload = await request.json().catch(() => null) as { password?: unknown } | null;
  // Trimmed like every other place a password is entered, so the one typed here is the one the login
  // accepts: a stray space pasted along does not fail the link while it would pass the login.
  const password = normalizeString(payload?.password);
  if (!token || !password) {
    return errorResponse(
      "Provider link confirmation expired. Sign in normally or start the provider login again.",
      "link_confirmation_expired",
      400,
    );
  }

  try {
    const confirmed = await confirmExternalIdentityLink({
      siteId: site.id,
      token,
      password,
    });
    const session = await beginSiteAuthenticationSession({
      request,
      userId: confirmed.user.id,
      siteId: site.id,
      coreRoleFlags: confirmed.authorization.coreRoleFlags,
      authMethodKeys: [confirmed.methodKey, "password"],
      nextPath: confirmed.nextPath,
      ipAddress: readRequestIp(request),
      userAgent: readRequestUserAgent(request),
    });
    const complete = session.authState === PHI_AUTH_SESSION_STATES.complete;
    if (complete) {
      await recordUserSiteLogin(confirmed.user.id, site.id);
    }
    const area = resolvePhiUserArea({
      authenticated: true,
      roleClaims: confirmed.authorization.roleClaims,
      accountFlags: confirmed.user.flags,
    });
    const runtime = await getSiteRuntimeConfig(site.id);
    const locale = resolveSignedInLocale(request, {
      user: confirmed.user,
      defaultLocale: runtime?.defaultLocale ?? site.defaultLocale,
      availableLocales: runtime?.availableLocales.map((option) => option.code) ?? [site.defaultLocale],
    });
    const response = NextResponse.json({
      complete,
      next: confirmed.nextPath,
      ...(complete ? { area } : {
        workflow: {
          state: session.authState === PHI_AUTH_SESSION_STATES.factorEnrollmentRequired
            ? "factor-enrollment-required"
            : "factor-challenge-required",
          methodKeys: session.workflowMethodKeys,
          next: confirmed.nextPath,
        },
      }),
    });
    setSignInCookies(response, { session, complete, area, locale, accountFlags: confirmed.user.flags });
    clearAuthLinkCookie(response);
    logRuntimeEvent("info", complete ? "auth.provider.linked" : "auth.provider.linked_factor_required", {
      message: complete
        ? "Provider identity linked and login succeeded."
        : "Provider identity linked and requires another factor.",
      siteKey: site.key,
      userId: confirmed.user.id,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { provider: confirmed.methodKey },
    });
    return response;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "AUTH_LINK_FAILED";
    logRuntimeEvent("warn", "auth.provider.link_failed", {
      message: "Provider identity link confirmation failed.",
      siteKey: site.key,
      method: request.method,
      path: request.nextUrl.pathname,
      error: normalizeLogThrowable(error),
      meta: { reason },
    });
    if (reason === "AUTH_LINK_INVALID_CREDENTIALS") {
      return errorResponse(
        "The password is incorrect. The login provider was not linked.",
        "link_confirmation_invalid_credentials",
        401,
      );
    }
    if (reason === "AUTH_LINK_ACCOUNT_DISABLED") {
      return errorResponse("Account disabled.", "account_disabled", 403);
    }
    if (reason === "AUTH_LINK_PASSWORD_UNAVAILABLE") {
      return errorResponse(
        "This account cannot confirm linking with a password.",
        "link_confirmation_password_unavailable",
        409,
      );
    }
    return errorResponse(
      "Provider link confirmation expired. Sign in normally or start the provider login again.",
      "link_confirmation_expired",
      410,
    );
  }
}
