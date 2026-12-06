import { NextRequest, NextResponse } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildSessionCookieValue,
  createSessionId,
  CSRF_COOKIE_NAME,
  DEVICE_COOKIE_NAME,
  LOCALE_COOKIE_NAME,
  parseDeviceCookieValue,
  parseSessionCookieValue,
  resolveSignedInLocale,
  setCsrfCookie,
  setDeviceCookie,
  setLocaleCookie,
} from "./auth";

/**
 * What a Session cookie has to say before anybody looks the Session up.
 *
 * The id is read straight into a `uuid` column, so a cookie the parser lets through decides whether
 * the query answers or raises. A value that cannot name a Session is no Session: it has to be refused
 * here, where the caller already handles `null`, and not in Postgres, where it is a 500 on every route
 * that asks who is signed in -- the Login page included.
 */
describe("parseSessionCookieValue", () => {
  it("reads the value that buildSessionCookieValue writes", () => {
    const sessionId = createSessionId();
    const parsed = parseSessionCookieValue(buildSessionCookieValue(sessionId, "s3cret"));

    expect(parsed).toEqual({ sessionId, sessionSecret: "s3cret" });
  });

  it("keeps a secret that contains dots whole", () => {
    const sessionId = createSessionId();
    const parsed = parseSessionCookieValue(`${sessionId}.a.b.c`);

    expect(parsed).toEqual({ sessionId, sessionSecret: "a.b.c" });
  });

  it.each([
    ["empty", ""],
    ["missing", null],
    ["no separator", "11111111-1111-1111-1111-111111111111"],
    ["no secret", "11111111-1111-1111-1111-111111111111."],
    ["no id", ".secret"],
    ["id that is not a uuid", "garbage.secret"],
    ["numeric id from an older cookie", "4711.secret"],
    ["uuid with a trailing character", "11111111-1111-1111-1111-111111111111a.secret"],
  ])("refuses a cookie with %s", (_case, value) => {
    expect(parseSessionCookieValue(value)).toBeNull();
  });
});

/**
 * Which language a signed-in person is served.
 *
 * `preferred_locale` is empty until somebody answers the question under their profile, and that absence
 * is the switch: then the language the browser is being read in decides -- the cookie the language
 * switch wrote, else `Accept-Language`, else the Site default. Sign-in used to resolve from the column
 * alone and then overwrite the cookie with the result, so a visitor who had just chosen German in the
 * Public Area was handed the Site default by an account that had never been asked.
 */
describe("resolveSignedInLocale", () => {
  const availableLocales = ["en", "de", "fr"];

  function signIn(input: {
    cookie?: string;
    acceptLanguage?: string;
    preferredLocale?: string | null;
  }) {
    const headers = new Headers();
    if (input.cookie) {
      headers.set("cookie", `${LOCALE_COOKIE_NAME}=${input.cookie}`);
    }
    if (input.acceptLanguage) {
      headers.set("accept-language", input.acceptLanguage);
    }
    return resolveSignedInLocale(
      new NextRequest("https://example.test/api/v1/auth/password/login", { headers }),
      {
        user: { preferredLocale: input.preferredLocale ?? null },
        defaultLocale: "en",
        availableLocales,
      },
    );
  }

  it("keeps the language the browser was reading in when nobody has answered", () => {
    expect(signIn({ cookie: "de" })).toBe("de");
  });

  it("serves the saved language instead, because answering is what outranks the cookie", () => {
    expect(signIn({ cookie: "de", preferredLocale: "fr" })).toBe("fr");
  });

  it("falls back to the browser's own preference, then to the Site default", () => {
    expect(signIn({ acceptLanguage: "de-CH,de;q=0.9" })).toBe("de");
    expect(signIn({})).toBe("en");
    expect(signIn({ cookie: "es", acceptLanguage: "es-ES" })).toBe("en");
  });

  it("ignores an answer in a language this Site does not offer", () => {
    expect(signIn({ cookie: "de", preferredLocale: "es" })).toBe("de");
  });
});

/**
 * The locale cookie carries the same attributes as the other cookies a browser may read. It was the
 * one written without `secure`, so in production it alone would still travel over plain http.
 */
describe("setLocaleCookie", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is secure in production, exactly like the CSRF cookie", () => {
    vi.stubEnv("NODE_ENV", "production");
    const response = NextResponse.json({});

    setLocaleCookie(response, "de");
    setCsrfCookie(response, "token");

    expect(response.cookies.get(LOCALE_COOKIE_NAME)).toMatchObject({ value: "de", secure: true, sameSite: "lax" });
    expect(response.cookies.get(CSRF_COOKIE_NAME)).toMatchObject({ secure: true });
  });

  it("stays plain outside production, where the dev site has no https", () => {
    vi.stubEnv("NODE_ENV", "test");
    const response = NextResponse.json({});

    setLocaleCookie(response, "de");

    expect(response.cookies.get(LOCALE_COOKIE_NAME)?.secure).toBeFalsy();
  });
});

/**
 * The device cookie names a browser and nothing else: a random UUID, kept from scripts, as long-lived as
 * a browser allows, and read back only where it is still a UUID -- it goes into a `uuid` column.
 */
describe("the device cookie", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads a UUID, in either case, and nothing else", () => {
    const id = createSessionId();
    expect(parseDeviceCookieValue(id)).toBe(id);
    expect(parseDeviceCookieValue(` ${id.toUpperCase()} `)).toBe(id);
    expect(parseDeviceCookieValue("user@example.test")).toBeNull();
    expect(parseDeviceCookieValue(`${id}.secret`)).toBeNull();
    expect(parseDeviceCookieValue("")).toBeNull();
    expect(parseDeviceCookieValue(null)).toBeNull();
  });

  it("is HttpOnly, Lax, host-bound, secure in production and lives 400 days", () => {
    vi.stubEnv("NODE_ENV", "production");
    const response = NextResponse.json({});
    const now = Date.UTC(2026, 11, 6);

    setDeviceCookie(response, "0f1e2d3c-4b5a-4968-8776-655443322110", now);

    const cookie = response.cookies.get(DEVICE_COOKIE_NAME);
    expect(cookie).toMatchObject({
      value: "0f1e2d3c-4b5a-4968-8776-655443322110",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    });
    expect(cookie?.domain).toBeUndefined();
    expect(new Date(cookie!.expires!).getTime()).toBe(now + 400 * 24 * 60 * 60 * 1000);
  });
});
