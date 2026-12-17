import { after, NextRequest, NextResponse } from "next/server";

import { getUserAccountById } from "@/db/user-accounts";
import { getSiteRuntimeConfig } from "@/db/sites";
import { getEffectiveUserSiteAuthorization, recordUserSiteLogin } from "@/db/user-site-memberships";
import {
  AUTH_APPLE_NAME_COOKIE_NAME,
  AUTH_FLOW_COOKIE_NAME,
  clearAuthAppleNameCookie,
  clearAuthFlowCookie,
  createCsrfToken,
  setAuthAppleNameCookie,
  setAuthLinkCookie,
  clearAreaCookie,
  readRequestIp,
  readRequestUserAgent,
  resolveSignedInLocale,
  setAreaCookie,
  setCsrfCookie,
  setLocaleCookie,
  setDeviceCookie,
  setSessionCookie,
  setThemeModeCookie,
} from "@/lib/auth";
import { resolveUserThemeModeName } from "@/lib/user-flags";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { logRuntimeEvent } from "@/lib/log";
import { normalizeProviderKey } from "@/lib/site-auth/contracts";
import { findAuthProviderCatalogEntry } from "@/lib/site-auth/installation-catalog";
import { PHI_AUTH_SESSION_STATES } from "@/lib/site-auth/contracts";
import { beginSiteAuthenticationSession } from "@/lib/site-auth/assurance";
import { openAppleName, sealAppleName } from "@/lib/site-auth/apple-name-cookie";
import { adoptExternalProfile } from "@/lib/site-auth/external-profile-apply";
import { parseAppleUserParameter } from "@/lib/site-auth/external-profile";
import { resolveExternalLogin } from "@/lib/site-auth/external-login";
import { createExternalIdentityLinkChallenge } from "@/lib/site-auth/identity-link-flow";
import { completeProviderAuthentication } from "@/lib/site-auth/provider-flow";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";
import { resolvePhiUserArea } from "@/lib/user-area";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ provider: string }> };

function failureRedirect(publicUrl: string, code: string) {
  const url = new URL("/login", publicUrl);
  url.searchParams.set("auth", code.toLowerCase());
  const response = NextResponse.redirect(url);
  clearAuthFlowCookie(response);
  clearAuthAppleNameCookie(response);
  return response;
}

/** What a form-post callback carries on to the GET below: the answer, never the ID token or the name. */
const FORM_POST_CALLBACK_PARAMETERS = ["code", "state", "error"] as const;

/**
 * Apple's callback, which arrives as a form post (`response_mode=form_post`) from Apple's own page.
 *
 * It is not answered here but turned into the GET every other provider arrives with. The flow cookie
 * that binds the state to this browser is SameSite=Lax, and a browser leaves it off a POST from another
 * site -- so this request cannot tell who is standing here, and nothing is redeemed on it. The browser
 * follows the 303 as a top-level GET, which carries the cookie, and the GET checks it exactly as for
 * Google. The redirect is relative: the browser posted to the registered callback URL, and its own
 * origin is the one the transaction was started for.
 */
export async function POST(request: NextRequest, context: Context) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) {
    return guardError;
  }
  const methodKey = normalizeProviderKey((await context.params).provider);
  if (!methodKey || !findAuthProviderCatalogEntry(methodKey)?.signingKeyMode) {
    return NextResponse.json({ error: "Method not allowed." }, { status: 405 });
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "Invalid callback form." }, { status: 400 });
  }
  const query = new URLSearchParams();
  for (const key of FORM_POST_CALLBACK_PARAMETERS) {
    const value = form.get(key);
    if (typeof value === "string" && value) {
      query.set(key, value);
    }
  }
  const response = new NextResponse(null, {
    status: 303,
    headers: {
      location: `/api/auth/providers/${encodeURIComponent(methodKey)}/callback?${query.toString()}`,
      "cache-control": "no-store",
    },
  });
  /*
   * Apple names the person only here, in this one form body. The name does not travel in the redirect's
   * address; it is sealed into a short-lived HttpOnly cookie the GET reads and clears, and only used
   * where a stored name is empty. It is sealed together with the flow's state, and the GET uses it only
   * for the same state: the POST is unauthenticated, so the cookie alone proves nothing about the flow.
   */
  const appleName = parseAppleUserParameter(form.get("user"));
  const flowState = query.get("state");
  if (appleName && flowState) {
    setAuthAppleNameCookie(response, sealAppleName(appleName, flowState), new Date(Date.now() + 10 * 60 * 1000));
  }
  return response;
}

export async function GET(request: NextRequest, context: Context) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) {
    return guardError;
  }
  const siteContext = await requireSiteFromExplicitKeyRequest(request);
  if (siteContext.error || !siteContext.site) {
    return siteContext.error;
  }
  const runtime = await getSiteRuntimeConfig(siteContext.site.id);
  if (!runtime) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }
  const methodKey = normalizeProviderKey((await context.params).provider);
  if (!methodKey) {
    return failureRedirect(runtime.publicUrl, "provider_unknown");
  }
  /*
   * The browser has to be the one that started this flow. The transaction row proves the state was
   * issued; the cookie proves it was issued to whoever is standing here. Without the second half a
   * callback URL could be handed to somebody else, and their browser would sign in as the account the
   * flow's starter authenticated at the provider.
   */
  const startedState = request.cookies.get(AUTH_FLOW_COOKIE_NAME)?.value?.trim() ?? "";
  const callbackState = request.nextUrl.searchParams.get("state")?.trim() ?? "";
  if (!startedState || !callbackState || startedState !== callbackState) {
    logRuntimeEvent("warn", "auth.provider.state_unbound", {
      message: "Provider callback refused because this browser did not start the flow.",
      siteKey: siteContext.site.key,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { provider: methodKey },
    });
    return failureRedirect(runtime.publicUrl, "provider_state_mismatch");
  }

  try {
    const completed = await completeProviderAuthentication({
      siteId: siteContext.site.id,
      sitePublicUrl: runtime.publicUrl,
      methodKey,
      requestUrl: request.url,
      appleName: methodKey === "apple"
        ? openAppleName(request.cookies.get(AUTH_APPLE_NAME_COOKIE_NAME)?.value, callbackState)
        : null,
    });
    const resolution = await resolveExternalLogin({
      siteId: siteContext.site.id,
      identity: completed.identity,
      trustedForAutoLink: completed.trustedForAutoLink,
    });
    if (!resolution.ok) {
      if (resolution.code === "link_required") {
        const challenge = await createExternalIdentityLinkChallenge({
          siteId: siteContext.site.id,
          userId: resolution.userId,
          methodKey,
          providerInstallationKey: completed.providerInstallationKey,
          identity: completed.identity,
          nextPath: completed.nextPath,
        });
        const destination = new URL("/login", runtime.publicUrl);
        destination.searchParams.set("auth", "link_required");
        destination.searchParams.set("next", completed.nextPath);
        const response = NextResponse.redirect(destination);
        setAuthLinkCookie(response, challenge.token, challenge.expiresAt);
        clearAuthFlowCookie(response);
        return response;
      }
      return failureRedirect(runtime.publicUrl, resolution.code);
    }
    const authorization = await getEffectiveUserSiteAuthorization(resolution.userId, siteContext.site.id);
    if (!authorization.enabled) {
      return failureRedirect(runtime.publicUrl, "account_disabled");
    }
    const session = await beginSiteAuthenticationSession({
      request,
      userId: resolution.userId,
      siteId: siteContext.site.id,
      coreRoleFlags: authorization.coreRoleFlags,
      authMethodKeys: [methodKey],
      nextPath: completed.nextPath,
      ipAddress: readRequestIp(request),
      userAgent: readRequestUserAgent(request),
    });
    const complete = session.authState === PHI_AUTH_SESSION_STATES.complete;
    if (complete) {
      await recordUserSiteLogin(resolution.userId, siteContext.site.id);
    }
    const area = resolvePhiUserArea({ authenticated: true, roleClaims: authorization.roleClaims });
    const destination = complete
      ? new URL(completed.nextPath, runtime.publicUrl)
      : new URL("/login", runtime.publicUrl);
    // Redeemed: the flow this browser started is over, whichever way it ended.
    if (!complete) {
      destination.searchParams.set("auth", "continue");
      destination.searchParams.set("next", completed.nextPath);
    }
    const response = NextResponse.redirect(destination);
    // Redeemed: the flow this browser started is over, whichever way it ended.
    clearAuthFlowCookie(response);
    clearAuthAppleNameCookie(response);
    const csrfToken = createCsrfToken();
    const user = await getUserAccountById(resolution.userId);
    const locale = resolveSignedInLocale(request, {
      user,
      defaultLocale: runtime.defaultLocale,
      availableLocales: runtime.availableLocales.map((option) => option.code),
    });
    setSessionCookie(response, session.id, session.secret, session.expiresAt);
    setDeviceCookie(response, session.deviceId);
    setCsrfCookie(response, csrfToken);
    if (complete) {
      setAreaCookie(response, area, session.expiresAt);
    } else {
      clearAreaCookie(response);
    }
    setLocaleCookie(response, locale, session.expiresAt);
    setThemeModeCookie(response, resolveUserThemeModeName(user?.flags), session.expiresAt);
    // Names and the picture are read once, when the account is created through this sign-in -- never at a
    // later one, so a field the person cleared does not come back. After the response is on its way: a
    // failure there is logged and never reaches the person signing in.
    if (resolution.created) {
      const adopted = {
        site: { id: siteContext.site.id, key: siteContext.site.key },
        userId: resolution.userId,
        providerKey: methodKey,
        profile: completed.identity.profile,
      };
      after(() => adoptExternalProfile(adopted));
    }
    logRuntimeEvent("info", complete ? "auth.provider.success" : "auth.provider.factor_required", {
      message: complete ? "Provider login succeeded." : "Provider login requires another factor.",
      siteKey: siteContext.site.key,
      userId: resolution.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { provider: methodKey, created: resolution.created, linked: resolution.linked },
    });
    return response;
  } catch (error) {
    const code = error instanceof Error ? error.message : "AUTH_PROVIDER_CALLBACK_FAILED";
    logRuntimeEvent("warn", "auth.provider.failed", {
      message: "Provider login failed.",
      siteKey: siteContext.site.key,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { provider: methodKey, reason: code },
    });
    return failureRedirect(runtime.publicUrl, "provider_failed");
  }
}
