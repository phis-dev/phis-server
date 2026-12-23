import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { getPhisConfigSync } from "@/lib/config";
import { SESSION_COOKIE_NAME, sha256Hex } from "@/lib/auth";
import { readPhiClientIp } from "@/lib/helpers/request";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { PHIS_FORM_RELAY_HEADER, PHIS_SITE_KEY_HEADER, PHIS_TOKEN_HEADER } from "@/lib/constants/http-headers";
import { findPhisSiteCredentialWithDb, notePhisSiteCredentialUseWithDb } from "@/db/site-credentials.mts";
import { getPool } from "@/lib/db";
import { normalizePhiSiteKey } from "@/lib/helpers/normalize";

const AUTH_HEADER = "authorization";

/**
 * The paths where 60 a minute is the wrong number, and what the right one is measuring.
 *
 * The default fits a page fetching its own data. `/api/v1/tr` is not that: it is a batch endpoint of up
 * to 50 messages, and its public caller is another installation asking a mirror for the platform's own
 * copy (TRANSLATIONS.md, "Translation modes"). A cold installation asks once per Label Set per register,
 * which is around seventy requests for one locale -- so a ceiling that cannot clear that in one sitting
 * shuts out precisely the caller a mirror exists for.
 *
 * It was exempt altogether until now, which was never a limit for anybody it applied to: the internal
 * token was already exempt one condition below, so the exemption only ever covered a public caller. The
 * README has described the intended behaviour the whole time.
 *
 * This bounds load, not spend. A public request reaches a provider only where
 * `translation.allowPublicWrites` is on, and with 50 texts to a batch no requests-per-minute figure is
 * a sensible ceiling on a bill -- that is the write flag's job, and the catalogue's.
 *
 * A caller refused here is not broken, it is on its own: the CDN step reads any non-2xx as "not held
 * there" and falls through to its own provider. A `429` therefore costs the caller money rather than an
 * error, which is why this number is generous rather than careful.
 */
const RATE_LIMIT_PER_MINUTE_BY_PATH: Record<string, number> = {
  "/api/v1/tr": 120,
};

/** How many submissions a minute one visitor gets through the Site's form relay. */
export const FORM_RELAY_SUBMISSIONS_PER_MINUTE = 30;

function readCookieValue(request: Request, name: string) {
  for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
    const separator = pair.indexOf("=");
    if (separator > 0 && pair.slice(0, separator).trim() === name) {
      return pair.slice(separator + 1).trim() || null;
    }
  }
  return null;
}

/*
 * The visitor behind a relayed submission: their session where the relay forwarded one, else the
 * address a trusted proxy vouched for. Neither is there for an anonymous form behind no trusted hop, and
 * then nothing is counted here -- one shared bucket would lock every anonymous visitor out at once. The
 * credential routes (login, reset, register, contact) keep their own per-subject limits for that case.
 */
function readFormRelayVisitor(request: Request) {
  const session = readCookieValue(request, SESSION_COOKIE_NAME);
  if (session) {
    return `session:${sha256Hex(session).slice(0, 32)}`;
  }
  const address = readPhiClientIp(request);
  return address ? `address:${address}` : null;
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/*
 * Whether a browser sent this write from somewhere other than the Site's own pages.
 *
 * `/api/site/*` authenticates by the session cookie alone, and SameSite=Lax still sends it from a
 * sibling subdomain; `request.json()` ignores the Content-Type, so a `text/plain` POST -- a simple
 * request, no preflight -- was read and acted on. The Site's proxy forwards what the browser said about
 * the request, so it is decided here: `Sec-Fetch-Site` where the browser sends it, which only
 * `same-origin` passes; else `Origin` against the host the Site forwarded for. Neither header is no
 * browser context -- the Site's own server-side calls, a CLI -- and nothing a CSRF page can make a
 * browser send.
 */
function isCrossOriginBrowserWrite(request: Request) {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite) {
    return fetchSite !== "same-origin";
  }
  const origin = request.headers.get("origin")?.trim();
  if (!origin) {
    return false;
  }
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host"))
    ?.trim()
    .toLowerCase();
  try {
    return origin === "null" || !host || new URL(origin).host.toLowerCase() !== host;
  } catch {
    return true;
  }
}

/**
 * The class of a route that takes a token (SPLIT-HOST-AND-SITE-CLI.md, T1).
 *
 * `site`: a Site runtime's own calls -- `auth/*`, `site/*`, `forms/*`, `/api/site/*`, Module media and
 * products, Add-on routes with `auth: "internal"`. Only a transport key of exactly the Site
 * `x-phis-site-key` names opens it (`phis.site_credentials`); the operator's token does not, and neither
 * does a Site's key on a request that names no Site. The key says which Site, not who is asking: the Site
 * relays browser requests under `/api/addons` with it, so an `internal` Add-on route is open to any
 * visitor and authorizes the caller itself.
 *
 * `operator`: what the operator's `phis` CLI carries out through the serving instance -- Add-on commands
 * and jobs, the mail outbox, Media imports and repairs, `/api/v1/operator/sites/*`. Only
 * `api.internalToken` opens it; a Site's key does not.
 */
export type ApiV1TokenClass = "site" | "operator";

type GuardOptions = {
  /**
   * The route's class. Absent, any token -- the public one included -- passes, and with `allowMissingToken`
   * none; a Site's key then passes without `x-phis-site-key` too, and the request is not Site-scoped.
   */
  token?: ApiV1TokenClass;
  allowMissingToken?: boolean;
};

/**
 * Who presented which token: the operator, a Site by its own key, the public read token, or nobody.
 *
 * `site` is a key of the Site `x-phis-site-key` names, or -- where the request names none -- an active key
 * of whichever Site it was issued to. The second is what a Site's global translations are (`/api/v1/tr`
 * without the header: the header there selects the Site's own catalogue). It opens nothing Site-scoped: a
 * route of class `site` still wants the Site named, and every Site-scoped read takes its Site from the
 * header alone (`resolveSiteFromHeaders`).
 */
export type ApiV1TokenMode = "operator" | "site" | "public" | null;

function getPublicToken() {
  return getPhisConfigSync().api?.publicToken?.trim() ?? "";
}

function getOperatorToken() {
  return getPhisConfigSync().api?.internalToken?.trim() ?? "";
}

function readProvidedToken(request: Request) {
  const tokenFromHeader = request.headers.get(PHIS_TOKEN_HEADER)?.trim();
  const tokenFromAuth = request.headers.get(AUTH_HEADER);
  const authMatch =
    tokenFromAuth?.toLowerCase().startsWith("bearer ") ? tokenFromAuth.slice(7).trim() : "";

  return tokenFromHeader || authMatch || "";
}

/** Equal without saying how far apart: both sides are digested first, so their lengths leak nothing either. */
function sameSecret(provided: Buffer, expected: string) {
  return expected !== "" && timingSafeEqual(provided, createHash("sha256").update(expected, "utf8").digest());
}

/*
 * A Site key Core has just confirmed, so a page's dozen calls cost one lookup rather than twelve. Held
 * for SITE_KEY_CACHE_MS: a revoked key is refused by every instance within that time. The map is cleared,
 * not grown, past SITE_KEY_CACHE_MAX entries.
 *
 * A key that is not found is held briefly too, per address: the same key for the same Site from the same
 * address is refused for SITE_KEY_MISS_MS without asking again, so an instance still running a revoked key
 * costs one lookup per window, not one per call. An address that brings SITE_KEY_MISSES_PER_ADDRESS keys
 * the database did not know within that window -- made-up tokens, not a stale one -- gets no lookup for any
 * key it has not been confirmed for until the window ends. Only an address a trusted proxy vouched for is
 * counted: without one every caller shares "no address", and one of them could shut the others out. Both
 * maps are cleared, not grown, past SITE_KEY_MISS_MAX entries.
 */
const SITE_KEY_CACHE_MS = 30_000;
const SITE_KEY_CACHE_MAX = 512;
const SITE_KEY_USE_NOTE_MS = 60 * 60_000;
const SITE_KEY_MISS_MS = 10_000;
const SITE_KEY_MISSES_PER_ADDRESS = 20;
const SITE_KEY_MISS_MAX = 1_024;
const siteKeyCache = new Map<string, { id: string; until: number }>();
const siteKeyUseNoted = new Map<string, number>();
const siteKeyMisses = new Map<string, number>();
const siteKeyMissesByAddress = new Map<string, { count: number; until: number }>();

/** For tests: forget the confirmed keys and the ones not found. */
export function resetApiV1SiteKeyCacheForTest() {
  siteKeyCache.clear();
  siteKeyUseNoted.clear();
  siteKeyMisses.clear();
  siteKeyMissesByAddress.clear();
}

function noteSiteKeyMiss(missKey: string, address: string | null, now: number) {
  if (siteKeyMisses.size >= SITE_KEY_MISS_MAX) siteKeyMisses.clear();
  siteKeyMisses.set(missKey, now + SITE_KEY_MISS_MS);
  if (!address) return;
  const window = siteKeyMissesByAddress.get(address);
  if (window && window.until > now) {
    window.count += 1;
    return;
  }
  if (siteKeyMissesByAddress.size >= SITE_KEY_MISS_MAX) siteKeyMissesByAddress.clear();
  siteKeyMissesByAddress.set(address, { count: 1, until: now + SITE_KEY_MISS_MS });
}

/** `siteKey` empty: the request names no Site, and the key is confirmed as whichever Site's it is. */
async function confirmSiteKey(siteKey: string, secretHash: Buffer, address: string | null) {
  const cacheKey = `${secretHash.toString("hex")}\n${siteKey}`;
  const now = Date.now();
  const cached = siteKeyCache.get(cacheKey);
  if (cached && cached.until > now) return cached.id;
  const missKey = `${address ?? ""}\n${cacheKey}`;
  if ((siteKeyMisses.get(missKey) ?? 0) > now) return null;
  const window = address ? siteKeyMissesByAddress.get(address) : undefined;
  if (window && window.until > now && window.count >= SITE_KEY_MISSES_PER_ADDRESS) return null;
  const found = await findPhisSiteCredentialWithDb(getPool(), { siteKey: siteKey || null, secretHash });
  if (!found) {
    siteKeyCache.delete(cacheKey);
    noteSiteKeyMiss(missKey, address, now);
    return null;
  }
  if (siteKeyCache.size >= SITE_KEY_CACHE_MAX) siteKeyCache.clear();
  siteKeyCache.set(cacheKey, { id: found.id, until: now + SITE_KEY_CACHE_MS });
  // `last_used_at` to within an hour: one write per key, instance and hour, never one per request.
  if ((siteKeyUseNoted.get(found.id) ?? 0) + SITE_KEY_USE_NOTE_MS <= now) {
    siteKeyUseNoted.set(found.id, now);
    void notePhisSiteCredentialUseWithDb(getPool(), found.id).catch(() => {});
  }
  return found.id;
}

async function resolveTokenMode(request: Request): Promise<ApiV1TokenMode> {
  const providedToken = readProvidedToken(request);
  if (!providedToken) {
    return null;
  }
  const provided = createHash("sha256").update(providedToken, "utf8").digest();
  if (sameSecret(provided, getOperatorToken())) {
    return "operator";
  }
  if (sameSecret(provided, getPublicToken())) {
    return "public";
  }
  const siteKey = normalizePhiSiteKey(request.headers.get(PHIS_SITE_KEY_HEADER));
  if (await confirmSiteKey(siteKey, provided, readPhiClientIp(request))) {
    return "site";
  }
  return null;
}

/** Whether the request names a Site (`x-phis-site-key`), which a route of class `site` requires. */
function namesSite(request: Request) {
  return normalizePhiSiteKey(request.headers.get(PHIS_SITE_KEY_HEADER)) !== "";
}

const tokenModes = new WeakMap<Request, Promise<ApiV1TokenMode>>();

/**
 * Which token this request carries, decided once per request: the guard and the handler after it ask
 * the same question and get the same answer for one lookup.
 */
export function readApiV1TokenMode(request: Request): Promise<ApiV1TokenMode> {
  let mode = tokenModes.get(request);
  if (!mode) {
    mode = resolveTokenMode(request);
    tokenModes.set(request, mode);
  }
  return mode;
}

export async function guardApiV1(request: Request, options: GuardOptions = {}) {
  const tokenMode = await readApiV1TokenMode(request);

  if (
    options.token
      ? tokenMode !== options.token || (options.token === "site" && !namesSite(request))
      : !options.allowMissingToken && tokenMode === null
  ) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  const userAgent = request.headers.get("user-agent") ?? "";
  if (!userAgent.trim()) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  const ua = userAgent.toLowerCase();
  // "cubot" is a maker of Android phones, whose browsers are people.
  if (/((?<!cu)bot|crawler|spider|scrapy|slurp|duckduckbot|bingbot|yandex|baiduspider)/.test(ua)) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  const path = new URL(request.url).pathname;
  if (
    path.startsWith("/api/site/") &&
    WRITE_METHODS.has(request.method) &&
    isCrossOriginBrowserWrite(request)
  ) {
    return NextResponse.json({ error: "Cross-origin write refused." }, { status: 403 });
  }

  const config = getPhisConfigSync();
  /*
   * The operator and a Site pass the per-address limit below. A Site's key speaks for every visitor of the
   * Site at once -- its server-side reads carry no visitor's address, so one bucket would be the whole
   * Site's -- and the one place it relays a visitor's own act, a form submission, is counted per visitor
   * instead. The operator's token is never a relay.
   */
  const shouldRateLimit = tokenMode !== "operator" && tokenMode !== "site" && config.api?.disableRateLimit !== true;

  if (
    tokenMode === "site" &&
    request.headers.get(PHIS_FORM_RELAY_HEADER) === "1" &&
    getPhisConfigSync().api?.disableRateLimit !== true
  ) {
    const visitor = readFormRelayVisitor(request);
    const retryAfter = visitor
      ? await checkRateLimit(`form-relay:${visitor}`, FORM_RELAY_SUBMISSIONS_PER_MINUTE)
      : null;
    if (retryAfter !== null) {
      return NextResponse.json(
        { error: "Too many requests." },
        { status: 429, headers: { "Retry-After": String(retryAfter) } },
      );
    }
  }

  if (shouldRateLimit) {
    /*
     * A path with its own allowance gets its own bucket. Sharing one would measure a generous path's
     * requests against a strict path's ceiling, and the refusal would land on whichever request came
     * next rather than on the one that was too many.
     */
    const limit = RATE_LIMIT_PER_MINUTE_BY_PATH[path];
    const retryAfter = limit == null
      ? await checkRateLimit(getClientIp(request))
      : await checkRateLimit(`${path}:${getClientIp(request)}`, limit);
    if (retryAfter !== null) {
      return NextResponse.json(
        { error: "Too many requests." },
        { status: 429, headers: { "Retry-After": String(retryAfter) } },
      );
    }
  }

  return null;
}
