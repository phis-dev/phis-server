import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import { NextResponse } from "next/server";
import {
  PHIS_MEMBER_TOKEN_HEADER,
  PHIS_RELAY_TOKEN_HEADER,
  PHIS_TRANSPORT_ADDRESS_HEADER,
} from "@phis/contracts/http";

import { getPhisConfigSync } from "@/lib/config";
import { parseSessionCookieValue, SESSION_COOKIE_NAME, sha256Hex, verifySecretHash } from "@/lib/auth";
import { readPhiClientIp } from "@/lib/helpers/request";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { readAccessBurstAddressKey } from "@/lib/access-records/normalize";
import { PHIS_FORM_RELAY_HEADER, PHIS_SITE_KEY_HEADER, PHIS_TOKEN_HEADER } from "@/lib/constants/http-headers";
import { PHIS_PUBLIC_PROXY_HEADER, PHIS_TRANSPORT_DOOR_HEADER } from "@/lib/proxy-cleared-headers";
import { isPhiTransportDoorMark } from "@/lib/transport-door";
import { findPhisLiveSessionSecretHashWithDb } from "@/db/site-session-secret.mts";
import { findPhisSiteCredentialWithDb, notePhisSiteCredentialUseWithDb } from "@/db/site-credentials.mts";
import { getPool } from "@/lib/db";
import { logRuntimeEvent } from "@/lib/log";
import { notePhiLogVia, openPhiLogRequest } from "@/lib/log-via";
import { resolvePhiMemberTokenRoute } from "@/lib/member-token/routes";
import { PHI_TRANSPORT_ACTS_PER_MINUTE_DEFAULT } from "@/lib/config-core";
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

/*
 * The transport host (`phis transport nginx|apache|caddy`): the web server name other Site hosts reach this
 * Core by. It forwards to the transport port, whose listener marks each request (`transport-listener.ts`);
 * what came in that way is answered for a confirmed Site key alone -- the operator's token, the public read
 * token and no token are all refused. On every other port `x-phis-transport-address` means nothing.
 */
export function isPhiTransportRequest(request: Request) {
  return request.headers.has(PHIS_TRANSPORT_DOOR_HEADER);
}

/**
 * What a door refuses before anybody is asked who they are: a door mark that is not this process's own, and
 * a request on the transport port whose web server named no sender.
 */
function refusePhiDoor(request: Request) {
  if (!isPhiTransportRequest(request)) return null;
  return isPhiTransportDoorMark(request.headers.get(PHIS_TRANSPORT_DOOR_HEADER)) && readKeyPeerAddress(request)
    ? null
    : forbidden();
}

export const PHIS_SITE_KEY_PUBLIC_NAME_REFUSAL =
  "A Site key is not accepted through Core's public name. A Site on another host reaches Core through the " +
  "transport host (`phis transport`), a Site on this host connects to Core locally.";

/*
 * Behind `phis proxy`, the package's web server files and the mirror doors of an API host. Decided by what the
 * request presents, never by looking a key up: a valid key, a revoked one and a made-up one are answered
 * alike, so the public name does not tell whether a leaked key still works. The operator's and the public
 * read token are the only ones it takes.
 *
 * `readsTokens`: the route reads its token from either header, so any other token is meant as a Site key.
 * The doors that read none -- Media delivery, hooks, an operator's session routes -- take `x-phis-token` and
 * the relay header for one, and leave an `Authorization` of the caller's own (a payment provider's) alone.
 */
function refusePhiSiteKeyThroughPublicName(request: Request, readsTokens = false) {
  if (!request.headers.has(PHIS_PUBLIC_PROXY_HEADER)) return null;
  const token = readProvidedToken(request);
  const claimsSiteKey = request.headers.has(PHIS_RELAY_TOKEN_HEADER) || (
    token !== "" &&
    (readsTokens || request.headers.has(PHIS_TOKEN_HEADER)) &&
    !isOperatorOrPublicToken(token)
  );
  return claimsSiteKey
    ? NextResponse.json({ error: PHIS_SITE_KEY_PUBLIC_NAME_REFUSAL }, { status: 403 })
    : null;
}

function isOperatorOrPublicToken(token: string) {
  const provided = createHash("sha256").update(token, "utf8").digest();
  return sameSecret(provided, getOperatorToken()) || sameSecret(provided, getPublicToken());
}

/** Where a key is counted: the transport host's peer there, the visitor the Site named elsewhere. */
function readKeyPeerAddress(request: Request) {
  if (!isPhiTransportRequest(request)) return readPhiClientIp(request);
  const address = request.headers.get(PHIS_TRANSPORT_ADDRESS_HEADER)?.trim().toLowerCase() ?? "";
  return isIP(address) ? address : null;
}

const TRANSPORT_ADDRESSES_MAX = 1_024;
const transportAddressesSeen = new Set<string>();

/** Says once per process that a Site key is used from an address this process has not seen it from. */
function noteTransportKeyAddress(request: Request, credentialId: string, siteKey: string) {
  if (!isPhiTransportRequest(request)) return;
  const address = readKeyPeerAddress(request);
  const seen = `${credentialId}\n${address ?? ""}`;
  if (transportAddressesSeen.has(seen)) return;
  if (transportAddressesSeen.size >= TRANSPORT_ADDRESSES_MAX) transportAddressesSeen.clear();
  transportAddressesSeen.add(seen);
  logRuntimeEvent("warn", "site.credential.new_address", {
    message: "A Site key was used over the transport host from a new address.",
    siteKey: siteKey || null,
    meta: { credentialId, address },
  });
}

const forbidden = () => NextResponse.json({ error: "Forbidden." }, { status: 403 });

/**
 * For the routes that ask no token of their own -- the readiness probe, Media delivery, operator-session
 * Add-on routes: none of them reads a member's token, so none opens to one, and over the transport host
 * they answer only beside the Site's own key. Null where the request may go on.
 */
export async function guardPhiTransportRequest(request: Request) {
  return refusePhiMemberTokenHeader(request) ?? guardPhiTransportKey(request);
}

/**
 * The key part of the rule alone, for a route that does work -- reads a body, looks a resource up -- before
 * the guard that decides who is asking: without it such a route would answer 400 or 404 over the transport
 * host to a caller with no key.
 */
export async function guardPhiTransportKey(request: Request) {
  const refused = refusePhiDoor(request) ?? refusePhiSiteKeyThroughPublicName(request);
  if (refused) return refused;
  if (!isPhiTransportRequest(request)) return null;
  return (await readApiV1TokenMode(request)) === "site" ? null : forbidden();
}

/**
 * An Add-on hook: no token and no person, and over the transport host a Site that forwards it -- its key as
 * `x-phis-relay-token`, which says who relays and nothing about who asks, or as `x-phis-token`. The only
 * routes that take the relay header.
 */
export async function guardPhiTransportHook(request: Request) {
  const refused = refusePhiMemberTokenHeader(request)
    ?? refusePhiDoor(request)
    ?? refusePhiSiteKeyThroughPublicName(request);
  if (refused) return refused;
  if (!isPhiTransportRequest(request) || (await readApiV1TokenMode(request)) === "site") return null;
  const relay = request.headers.get(PHIS_RELAY_TOKEN_HEADER)?.trim();
  if (relay) {
    const siteKey = normalizePhiSiteKey(request.headers.get(PHIS_SITE_KEY_HEADER));
    const credentialId = await confirmSiteKey(
      siteKey,
      createHash("sha256").update(relay, "utf8").digest(),
      readKeyPeerAddress(request),
    );
    if (credentialId) {
      noteTransportKeyAddress(request, credentialId, siteKey);
      return null;
    }
  }
  return forbidden();
}

function refusePhiMemberTokenHeader(request: Request) {
  return request.headers.has(PHIS_MEMBER_TOKEN_HEADER)
    ? NextResponse.json({ error: "No member token opens this route.", code: "member_token_route" }, { status: 403 })
    : null;
}

/*
 * What is counted over the transport host: acts nobody is signed in for -- signing in, registering, password
 * mails, forms -- a mail sent with the Site's sender, and the read of registrants' names and addresses. A key
 * alone, stolen, would otherwise do them without a limit. One budget per Site key and sender address (an IPv6
 * one by its /64, which one host has to itself), so each of a Site's hosts has its own. A live session of the named Site is not counted; a made-up cookie is.
 */
const TRANSPORT_COUNTED_ROUTES: readonly { path: RegExp; methods: ReadonlySet<string> }[] = [
  { path: /^\/api\/v1\/(auth|forms)\//u, methods: WRITE_METHODS },
  { path: /^\/api\/v1\/email\/send$/u, methods: new Set(["POST"]) },
  // HEAD is answered by the GET handler.
  { path: /^\/api\/v1\/admin\/customers\/registration-profile$/u, methods: new Set(["GET", "HEAD"]) },
];

async function holdsSiteSession(request: Request) {
  const parsed = parseSessionCookieValue(readCookieValue(request, SESSION_COOKIE_NAME));
  if (!parsed) return false;
  const secretHash = await findPhisLiveSessionSecretHashWithDb(getPool(), {
    sessionId: parsed.sessionId,
    siteKey: normalizePhiSiteKey(request.headers.get(PHIS_SITE_KEY_HEADER)),
  });
  return secretHash !== null && verifySecretHash(parsed.sessionSecret, secretHash);
}

async function refuseTooManyTransportActs(request: Request, path: string) {
  if (
    !TRANSPORT_COUNTED_ROUTES.some((route) => route.methods.has(request.method) && route.path.test(path)) ||
    getPhisConfigSync().api?.disableRateLimit === true ||
    (await holdsSiteSession(request))
  ) {
    return null;
  }
  const retryAfter = await checkRateLimit(
    `transport-act:${sha256Hex(readProvidedToken(request))}:${readAccessBurstAddressKey(readKeyPeerAddress(request) ?? "")}`,
    getPhisConfigSync().api?.transportActsPerMinute ?? PHI_TRANSPORT_ACTS_PER_MINUTE_DEFAULT,
  );
  return retryAfter === null
    ? null
    : NextResponse.json({ error: "Too many requests." }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
}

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
  transportAddressesSeen.clear();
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
  const credentialId = await confirmSiteKey(siteKey, provided, readKeyPeerAddress(request));
  if (credentialId) {
    noteTransportKeyAddress(request, credentialId, siteKey);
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

/** What a proxy or a Site's relay writes about a request that somebody else sent it. */
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"] as const;

/**
 * Whether a Site's own server asks for itself, as while rendering a page: its confirmed key, and nothing that
 * speaks of a visitor. A visitor's request the Site relays carries forwarding headers, with the address or
 * without it, and is not this.
 */
export async function isPhiSiteOwnServerCall(request: Request) {
  if (readPhiClientIp(request) !== null) return false;
  if (FORWARDING_HEADERS.some((name) => request.headers.get(name)?.trim())) return false;
  return namesSite(request) && (await readApiV1TokenMode(request)) === "site";
}

export async function guardApiV1(request: Request, options: GuardOptions = {}) {
  // Before the first await, so every record of this request can say how its person got in.
  openPhiLogRequest();
  const closed = refusePhiDoor(request) ?? refusePhiSiteKeyThroughPublicName(request, true);
  if (closed) return closed;
  const tokenMode = await readApiV1TokenMode(request);

  if (isPhiTransportRequest(request) && tokenMode !== "site") {
    return forbidden();
  }
  if (tokenMode === "operator") {
    notePhiLogVia("operator");
  }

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
  // A member's token opens the routes of its table and nothing else, and only beside the Site's own key. The
  // token itself is read with the person (`resolvePhiMemberTokenRequest`).
  if (request.headers.has(PHIS_MEMBER_TOKEN_HEADER)) {
    if (tokenMode !== "site" || !namesSite(request)) return forbidden();
    if (!resolvePhiMemberTokenRoute(request.method, path)) {
      return NextResponse.json(
        { error: "No member token opens this route.", code: "member_token_route" },
        { status: 403 },
      );
    }
  }
  if (
    path.startsWith("/api/site/") &&
    WRITE_METHODS.has(request.method) &&
    isCrossOriginBrowserWrite(request)
  ) {
    return NextResponse.json({ error: "Cross-origin write refused." }, { status: 403 });
  }

  if (isPhiTransportRequest(request)) {
    const refused = await refuseTooManyTransportActs(request, path);
    if (refused) return refused;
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
