import "server-only";

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type { NextRequest, NextResponse } from "next/server";

import { buildPhiClearedCookieOptions, buildPhiCookieOptions } from "@/lib/cookie-options";
import { readPhiClientIp } from "@/lib/helpers/request";
import { resolveSiteLocale } from "@/lib/locale";
import type { PhiUserThemeModeName } from "@/lib/user-flags";

export const SESSION_COOKIE_NAME = "phis_session";
export const CSRF_COOKIE_NAME = "phis_csrf";
export const AREA_COOKIE_NAME = "phis_area";
/** Named here and read in phis-ui as `PHI_THEME_MODE_COOKIE`; the two have to agree. */
export const THEME_MODE_COOKIE_NAME = "phis_theme_mode";
/**
 * The language this browser is being read in. Written by the locale switch in phis-ui as well, which is
 * why the name is stated once here and read everywhere rather than spelled out at each cookie call.
 */
export const LOCALE_COOKIE_NAME = "phis_locale";
export const AUTH_LINK_COOKIE_NAME = "phis_auth_link";
/**
 * The provider flow this browser started, so the callback can tell it from one somebody else began.
 *
 * `state` was verified against the transaction row alone, which tied the callback to a flow but not to
 * a browser: an attacker could start a flow, sign in at the provider as themselves, and hand the
 * callback URL to a victim, whose browser then received a session for the attacker's account. The
 * state travels in this cookie as well, and the callback is answered only where the two agree.
 */
export const AUTH_FLOW_COOKIE_NAME = "phis_auth_flow";
/** Apple's name from its form-post callback, encrypted, until the GET that finishes the login reads it. */
export const AUTH_APPLE_NAME_COOKIE_NAME = "phis_auth_apple_name";
/**
 * The browser a session was signed in from: a random id, written at sign-in where the browser carries
 * none, and recorded on the session (`user_sessions.device_id`). A completed sign-in revokes the other
 * live sessions of the same user with the same id, so one browser holds one session (owner, 2026-11-26).
 *
 * Random rather than derived from what a request shows. IP address and User-Agent are shared behind a NAT
 * or a carrier and arrive truncated, and a match on them would sign out somebody else's browser.
 */
export const DEVICE_COOKIE_NAME = "phis_device";

/** 400 days: the longest lifetime a browser grants a cookie. Renewed at every sign-in. */
const DEVICE_COOKIE_TTL_SECONDS = 60 * 60 * 24 * 400;

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;

/**
 * How long a session may wait for its second factor.
 *
 * Such a session holds the password and nothing more, and its only use is to try codes. Living as long
 * as a signed-in session gave whoever had the password two weeks of guessing, slowed only by the attempt
 * limit; ten minutes is enough to open an authenticator app and type a code.
 */
export const FACTOR_CHALLENGE_TTL_SECONDS = 60 * 10;

export function sha256Hex(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * The same SHA-256 as `sha256Hex`, as the 32 bytes the hash columns store (`BYTEA`).
 */
export function sha256Bytes(value: string) {
  return createHash("sha256").update(value).digest();
}

export function randomToken(byteLength = 32) {
  return randomBytes(byteLength).toString("hex");
}

export function createSessionId() {
  return randomUUID();
}

export function createSessionSecret() {
  return randomToken(32);
}

/** A UUID, like the session id, so the column can be one and a malformed cookie is recognised as such. */
export function createDeviceId() {
  return randomUUID();
}

export function createCsrfToken() {
  return randomToken(32);
}

export function buildSessionCookieValue(sessionId: string, sessionSecret: string) {
  return `${sessionId}.${sessionSecret}`;
}

/**
 * The shape `createSessionId` writes, which is also the shape `phis.user_sessions.id` stores.
 *
 * Reading the cookie has to state it, because the id goes straight into a `uuid` column and Postgres
 * refuses a value that is not one -- `22P02`, raised from the query rather than returned as an empty
 * result. An unreadable cookie is not a failed lookup that a caller can answer with "no session": it
 * is a thrown error, and it came back as a 500 from every route that asks who is signed in. Including
 * the Site locale resolution the Login page itself waits on, so the one page that could have replaced
 * the cookie was the one page that could not be reached.
 *
 * A cookie whose id cannot name a session is no session, and that is what this returns.
 */
const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseSessionCookieValue(value?: string | null) {
  const raw = value?.trim() ?? "";
  if (!raw) {
    return null;
  }

  const dotIndex = raw.indexOf(".");
  if (dotIndex <= 0 || dotIndex === raw.length - 1) {
    return null;
  }

  const sessionId = raw.slice(0, dotIndex).trim();
  const sessionSecret = raw.slice(dotIndex + 1).trim();

  if (!sessionSecret || !SESSION_ID_PATTERN.test(sessionId)) {
    return null;
  }

  return { sessionId, sessionSecret };
}

/**
 * The device id this browser carries, or null where it carries none or one that is not a UUID.
 *
 * Checked here for the reason the session id is: the value goes into a `uuid` column, and anything else
 * would be refused by PostgreSQL rather than treated as no device.
 */
export function parseDeviceCookieValue(value?: string | null) {
  const raw = value?.trim() ?? "";
  return SESSION_ID_PATTERN.test(raw) ? raw.toLowerCase() : null;
}

export function verifySecretHash(secret: string, expectedHash: Buffer) {
  const actual = sha256Bytes(secret);

  if (actual.length !== expectedHash.length) {
    return false;
  }

  return timingSafeEqual(actual, expectedHash);
}

export function buildSessionExpiresAt() {
  return new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
}

/**
 * `sameSite: "lax"` is load-bearing for `/api/site`, and it bears less than it may seem to.
 *
 * Those routes verify no CSRF token -- `verifyCsrfRequest` guards `/api/v1/auth/*` and nothing else,
 * and that token is the only check in the application that ties a state-changing request to our page.
 * What `Lax` does: a browser withholds the cookie from every cross-site subrequest (fetch, form POST,
 * iframe, image) and from a cross-site top-level POST. What it does not do: it still sends the cookie on
 * a cross-site top-level GET navigation, and on every same-site request -- "site" is the registrable
 * domain, so a sibling subdomain is a different origin but the same site and gets the cookie on a POST.
 *
 * The absence of CORS headers does not close that. It stops a foreign page from reading an answer and
 * forces a preflight only on a non-simple request (`PATCH`, `PUT`, `DELETE`, a JSON content type). A
 * `POST` sent as `text/plain`, form-encoded or multipart is a simple request: it goes out unasked, and
 * a route that parses the body as JSON whatever its declared type acts on it; that the sender cannot
 * read the reply changes nothing about the write. Against a cross-site page, then, `Lax` withholding
 * the cookie is the whole protection of `/api/site`; against a page on a same-site origin there is none.
 *
 * So the day this becomes `none` -- an embedding, an iframe, a third-party surface asking for it --
 * the POST routes under `/api/site` lose even that at once, and the request that reaches them may
 * change Site configuration. The check belongs in `requireSiteRoleApiContext`, which every one of them
 * already passes through; the work is on the calling side, where each writer has to send the header.
 * Do that first, not afterwards.
 */
export function setSessionCookie(response: NextResponse, sessionId: string, sessionSecret: string, expiresAt: Date) {
  response.cookies.set(
    SESSION_COOKIE_NAME,
    buildSessionCookieValue(sessionId, sessionSecret),
    buildPhiCookieOptions({ httpOnly: true, expires: expiresAt }),
  );
}

/**
 * Written at every sign-in, with the id the session recorded, so the cookie lives 400 days from the last
 * sign-in rather than from the first. Not cleared at logout: it names the browser, not the person.
 */
export function setDeviceCookie(response: NextResponse, deviceId: string, now = Date.now()) {
  response.cookies.set(
    DEVICE_COOKIE_NAME,
    deviceId,
    buildPhiCookieOptions({ httpOnly: true, expires: new Date(now + DEVICE_COOKIE_TTL_SECONDS * 1000) }),
  );
}

export function clearSessionCookie(response: NextResponse) {
  response.cookies.set(SESSION_COOKIE_NAME, "", buildPhiClearedCookieOptions({ httpOnly: true }));
}

export function setAuthLinkCookie(
  response: NextResponse,
  token: string,
  expiresAt: Date,
) {
  response.cookies.set(
    AUTH_LINK_COOKIE_NAME,
    token,
    buildPhiCookieOptions({ httpOnly: true, expires: expiresAt }),
  );
}

export function clearAuthLinkCookie(response: NextResponse) {
  response.cookies.set(AUTH_LINK_COOKIE_NAME, "", buildPhiClearedCookieOptions({ httpOnly: true }));
}

export function setAuthFlowCookie(response: NextResponse, state: string, expiresAt: Date) {
  response.cookies.set(
    AUTH_FLOW_COOKIE_NAME,
    state,
    buildPhiCookieOptions({ httpOnly: true, expires: expiresAt }),
  );
}

export function setAuthAppleNameCookie(response: NextResponse, value: string, expiresAt: Date) {
  response.cookies.set(
    AUTH_APPLE_NAME_COOKIE_NAME,
    value,
    buildPhiCookieOptions({ httpOnly: true, expires: expiresAt }),
  );
}

export function clearAuthAppleNameCookie(response: NextResponse) {
  response.cookies.set(AUTH_APPLE_NAME_COOKIE_NAME, "", buildPhiClearedCookieOptions({ httpOnly: true }));
}

export function clearAuthFlowCookie(response: NextResponse) {
  response.cookies.set(AUTH_FLOW_COOKIE_NAME, "", buildPhiClearedCookieOptions({ httpOnly: true }));
}

export function setCsrfCookie(response: NextResponse, csrfToken: string) {
  response.cookies.set(CSRF_COOKIE_NAME, csrfToken, buildPhiCookieOptions({ httpOnly: false }));
}

export function clearCsrfCookie(response: NextResponse) {
  response.cookies.set(CSRF_COOKIE_NAME, "", buildPhiClearedCookieOptions({ httpOnly: false }));
}

export function setAreaCookie(response: NextResponse, area: string, expiresAt?: Date) {
  response.cookies.set(
    AREA_COOKIE_NAME,
    area.trim().toLowerCase(),
    buildPhiCookieOptions({ httpOnly: false, expires: expiresAt }),
  );
}

export function clearAreaCookie(response: NextResponse) {
  response.cookies.set(AREA_COOKIE_NAME, "", buildPhiClearedCookieOptions({ httpOnly: false }));
}

/**
 * The account's Theme choice, mirrored where readers without a session can see it.
 *
 * Two of them cannot ask who is asking: the static proxy picks a render before any session is
 * resolved, and the script that runs before the first paint has none either. So the choice travels in
 * the request, the way `phis_locale` does -- the account remains where it is decided.
 *
 * `system` is the absence of a choice and clears the cookie rather than writing a third value. That
 * also matters on a browser this person has not used before: a stale cookie would otherwise outvote an
 * account that has since withdrawn its choice.
 */
export function setThemeModeCookie(
  response: NextResponse,
  themeMode: PhiUserThemeModeName,
  expiresAt?: Date,
) {
  if (themeMode === "system") {
    response.cookies.set(THEME_MODE_COOKIE_NAME, "", buildPhiClearedCookieOptions({ httpOnly: false }));
    return;
  }
  response.cookies.set(
    THEME_MODE_COOKIE_NAME,
    themeMode,
    buildPhiCookieOptions({ httpOnly: false, expires: expiresAt }),
  );
}

/**
 * The language a signed-in person is served, and the one rule every sign-in follows.
 *
 * A saved choice wins. Where there is none, what this browser is already being read in wins -- the
 * locale cookie the visitor wrote by picking a language in the Public Area, then their browser's own
 * preference, then the Site default. `preferred_locale` is `NULL` for an account that has never answered
 * the question, and that absence is the whole switch: nothing else may write the column, so a value
 * there is always somebody's answer.
 *
 * Sign-in used to resolve from `preferred_locale` alone and then overwrite the locale cookie with the
 * result, so a visitor who read the Public pages in German and then signed in was handed the Site
 * default by an account that had never been asked. The cookie is written from this answer afterwards, so
 * carrying the choice through costs nothing further -- it is already there.
 */
export function resolveSignedInLocale(
  request: NextRequest,
  input: {
    user: { preferredLocale?: string | null } | null | undefined;
    defaultLocale: string;
    availableLocales: readonly string[];
  },
) {
  return resolveSiteLocale({
    userPreferredLocale: input.user?.preferredLocale ?? null,
    cookieLocale: request.cookies.get(LOCALE_COOKIE_NAME)?.value ?? null,
    browserLocale: request.headers.get("accept-language"),
    defaultLocale: input.defaultLocale,
    availableLocales: input.availableLocales,
  }).locale;
}

/**
 * `secure` like every other cookie this file writes. It was the one left out, so in production it
 * was the one cookie a browser would still send over plain http -- not a secret, but no reason to be
 * the exception either, and the switch in phis-ui writes it with the same attribute on https.
 */
export function setLocaleCookie(response: NextResponse, locale: string, expiresAt?: Date) {
  response.cookies.set(
    LOCALE_COOKIE_NAME,
    locale,
    buildPhiCookieOptions({ httpOnly: false, expires: expiresAt }),
  );
}

export function readRequestIp(request: NextRequest) {
  return readPhiClientIp(request);
}

export function readRequestUserAgent(request: NextRequest) {
  const userAgent = request.headers.get("user-agent")?.trim() ?? "";
  return userAgent || null;
}

export function verifyCsrfRequest(request: NextRequest) {
  const headerToken = request.headers.get("x-csrf-token")?.trim() ?? "";
  const cookieToken = request.cookies.get(CSRF_COOKIE_NAME)?.value?.trim() ?? "";
  return Boolean(headerToken && cookieToken && headerToken === cookieToken);
}
