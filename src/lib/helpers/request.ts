/**
 * Shared request-parsing helpers for route handlers.
 *
 * These existed as ~45 identical route-local copies before being consolidated; keep additions here
 * instead of re-declaring them per route, so parsing behavior cannot drift between endpoints.
 */

import { NextResponse } from "next/server";

import { isPhiRecord } from "./record";

export function normalizeString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

/** A trimmed string, or null where nothing but whitespace -- or no string at all -- was sent. */
export function normalizeNullableString(value: unknown) {
  return normalizeString(value) || null;
}

/** What a Form field or a Table action sends for one value, as text: a number as its digits, else null. */
export function readTextOrNumber(value: unknown) {
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value : null;
}

/**
 * A whole number as a JSON body or a query string carries it, or null for anything else.
 *
 * Signed, because status and kind codes are not ids; a string has to be the number and nothing more,
 * so `"12abc"` is refused instead of being read as 12.
 */
export function normalizeNullableInteger(value: unknown) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value !== "string" || !/^-?\d+$/u.test(value.trim())) {
    return null;
  }
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * The positive ids of a submitted list, each read as `parseStrictPositiveInt` reads one.
 *
 * Numbers and digit strings alike: a declared Form's Select holds strings, a client holding ids sends
 * numbers, and both reach the same routes. Entries that are neither are dropped, as the lists were
 * always filtered rather than refused.
 */
export function normalizePositiveIdArray(value: unknown) {
  return Array.isArray(value)
    ? value
        .map((entry) => parseStrictPositiveInt(entry))
        .filter((entry): entry is number => entry !== null)
    : [];
}

/** The most a JSON body is read to where a route names no limit of its own. */
export const PHI_JSON_BODY_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The body as bytes, or null where it is longer than `limit`: refused on the declared length before anything
 * is read, and else while reading, so a body sent without one is never held past the limit.
 */
export async function readPhiBoundedBody(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return null;

  // No stream: an empty body, or an object that only answers `text()`. Then the limit is held to what it answers.
  if (!request.body) {
    const whole = new TextEncoder().encode(typeof request.text === "function" ? await request.text() : "");
    return whole.byteLength > limit ? null : whole;
  }

  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** A JSON body of at most `limit` bytes: `tooLarge`, else what it holds, null where it is no JSON. */
export async function readPhiBoundedJson(
  request: Request,
  limit: number = PHI_JSON_BODY_MAX_BYTES,
): Promise<{ tooLarge: true } | { tooLarge: false; value: unknown }> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readPhiBoundedBody(request, limit);
  } catch {
    return { tooLarge: false, value: null };
  }
  if (!bytes) return { tooLarge: true };
  try {
    return { tooLarge: false, value: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return { tooLarge: false, value: null };
  }
}

/** The 413 of a body over its limit. */
export function refusePhiBodyTooLarge(error = "Request body too large.") {
  return NextResponse.json({ error }, { status: 413 });
}

/**
 * Reads a JSON object body, or null for anything else: invalid JSON, an array, a primitive.
 *
 * For the routes that refuse such a body rather than reading it as empty; `readRequestBody` below is
 * the lenient twin for the routes whose every field is optional.
 */
export async function readJsonObjectBody(request: Request, limit?: number) {
  const read = await readPhiBoundedJson(request, limit);
  return !read.tooLarge && isPhiRecord(read.value) ? read.value : null;
}

/**
 * A JSON object body, or the 400 that refuses anything else.
 *
 * Nine routes wrote this guard by hand, with the same condition and their own wording; the wording is
 * still theirs to give.
 */
export async function requireJsonObjectBody(request: Request, error = "Invalid JSON body.", limit?: number) {
  const read = await readPhiBoundedJson(request, limit);
  if (read.tooLarge) {
    return { ok: false as const, response: refusePhiBodyTooLarge() };
  }
  const body = isPhiRecord(read.value) ? read.value : null;
  if (!body) {
    return { ok: false as const, response: NextResponse.json({ error }, { status: 400 }) };
  }
  return { ok: true as const, body };
}

/** Reads a JSON object body; anything else — invalid JSON, arrays, primitives — yields `{}`. */
export async function readRequestBody(request: Request, limit?: number) {
  return (await readJsonObjectBody(request, limit)) ?? {};
}

/**
 * Whether a request was sent by a page of this origin.
 *
 * For the few routes that act without a session -- the setup surface runs before any operator exists --
 * and would otherwise take a cross-site form POST, which a browser sends without a preflight.
 * `Sec-Fetch-Site` answers it where the browser sends it, which every current one does; without it the
 * `Origin` header has to name the host the request was addressed to. A request with neither is refused:
 * a browser always sends one of them on a POST, and a script that sends none is not a page of ours.
 */
export function isSameOriginRequest(request: { headers: Headers }) {
  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite) {
    return fetchSite === "same-origin";
  }
  const origin = request.headers.get("origin")?.trim();
  const host = request.headers.get("host")?.trim().toLowerCase();
  if (!origin || !host || origin === "null") {
    return false;
  }
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/**
 * A whole number of zero or more -- a flag word, a size, a count -- as a JSON body or a form carries it,
 * or null for anything else. Strict like `parseStrictPositiveInt`: `"12abc"` and `1.5` are refused.
 */
export function normalizeNonNegativeInteger(value: unknown) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== "string" || !/^\d+$/u.test(value.trim())) {
    return null;
  }
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parsePositiveInt(value: string | null | undefined) {
  const parsed = Number.parseInt((value ?? "").trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * A positive integer id and nothing near it: `"12abc"`, `"1.5"`, `-3` and `0` are refused rather than
 * cut down to something that names another row.
 */
export function parseStrictPositiveInt(value: unknown) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== "string" || !/^\d+$/u.test(value.trim())) {
    return null;
  }
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parsePositiveIntWithFallback(value: string | null | undefined, fallback: number) {
  return parsePositiveInt(value) ?? fallback;
}

/** The page size a list answers with when the caller names none. */
export const PHI_DEFAULT_PAGE_SIZE = 25;

/** The most rows one page of a list may ask for, whatever the caller names. */
export const PHI_MAX_PAGE_SIZE = 100;

/**
 * `page` and `pageSize` from a list's query string: one-based, positive, and capped at
 * `PHI_MAX_PAGE_SIZE`. Five list routes carried the same two lines with the same two numbers in them.
 */
export function parsePhiPagination(
  searchParams: URLSearchParams,
  defaultPageSize: number = PHI_DEFAULT_PAGE_SIZE,
) {
  return {
    page: parsePositiveIntWithFallback(searchParams.get("page"), 1),
    pageSize: Math.min(
      parsePositiveIntWithFallback(searchParams.get("pageSize"), defaultPageSize),
      PHI_MAX_PAGE_SIZE,
    ),
  };
}

/**
 * How many proxies in front of this process are ours.
 *
 * `X-Forwarded-For` is a list every hop appends to, so the entries an untrusted caller wrote and the
 * entries our own infrastructure observed sit in the same header, indistinguishable by shape. Only the
 * count tells them apart: the rightmost `n` were written by the `n` proxies we run, and the one before
 * them is the address the outermost of those actually saw.
 *
 * Named after the Express convention, and the value the shipped `.env` templates carry. Absent, it is
 * read as one, which is what the nginx profile this ships with builds: a caller who removed the
 * variable rather than setting it to `0` should not silently get a stricter answer than the
 * installation they were given.
 */
function resolveTrustedProxyHops() {
  const raw = process.env.TRUST_PROXY?.trim().toLowerCase() ?? "";
  if (raw === "false" || raw === "0") {
    return 0;
  }
  if (!raw || raw === "true") {
    return 1;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * The address the request actually came from, as far as anything here can know it.
 *
 * `X-Forwarded-For` first, because it is the header every reverse proxy writes -- `X-Real-IP` is an
 * nginx convention, and an installation behind Traefik, HAProxy or a CDN would not have one at all.
 *
 * Counted from the right rather than read from the left. The first entry is the one usually taken for
 * "the client" and is exactly the one a caller can invent: nginx's `$proxy_add_x_forwarded_for`, and
 * every other proxy's equivalent, appends to what arrived rather than replacing it. Skipping our own
 * hops from the end lands on the address the outermost proxy we run observed, which no caller can
 * write past.
 *
 * With no trusted proxy the header says nothing at all and is ignored -- behind nothing, every one of
 * these values is the caller's to invent, and that is answered by where the process listens rather
 * than here.
 *
 * Used for rate-limit keys and for the address recorded against a session, so the difference is not
 * cosmetic: reading the first entry lets one caller appear as an unlimited number of them.
 */
export function readPhiClientIp(request: { headers: Headers }) {
  const hops = resolveTrustedProxyHops();
  if (hops === 0) {
    return null;
  }

  const forwarded = (request.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  // A chain shorter than the hops we claim is not a shorter chain: it is a request that did not come
  // the way we think, so nothing in it has been vouched for.
  const observed = forwarded.length >= hops ? forwarded[forwarded.length - hops] : undefined;
  if (observed) {
    return observed;
  }

  // Only where the list is absent: a proxy that sets this and no `X-Forwarded-For` still overwrites it
  // per request, so it is the caller's only where there is no proxy -- the case ruled out above.
  return request.headers.get("x-real-ip")?.trim() || null;
}
