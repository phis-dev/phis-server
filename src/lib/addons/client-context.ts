import {
  PhisClientFlag,
  type PhisAddonClient,
  type PhisClientField,
  type PhisClientPlatform,
} from "@phis/contracts/addon";

import {
  PHIS_MEMBER_TOKEN_HEADER,
  PHIS_RELAY_TOKEN_HEADER,
  PHIS_TRANSPORT_ADDRESS_HEADER,
} from "@phis/contracts/http";

import { PHIS_PUBLIC_PROXY_HEADER, PHIS_TRANSPORT_DOOR_HEADER } from "../proxy-cleared-headers.ts";
import { readPhiClientIp } from "../helpers/request.ts";
import { parsePhiAcceptLanguage } from "../locale.ts";
import { readUserAgentOperatingSystem } from "../site-auth/user-agent-summary.ts";

/** The longest User-Agent handed on, as long as `user_sessions.user_agent` keeps. */
export const PHIS_CLIENT_USER_AGENT_MAX_LENGTH = 512;
/** The most languages handed on. */
export const PHIS_CLIENT_LANGUAGES_MAX = 8;

/**
 * Headers that speak of the client. An Add-on gets them through `context.client`, limited to what its
 * manifest asked for, and not through `headers`.
 */
const CLIENT_HEADERS = new Set([
  "user-agent",
  "accept-language",
  "referer",
  "dnt",
  "sec-gpc",
  "cookie",
  "forwarded",
  "x-real-ip",
]);

/**
 * Headers that are Core's own: a member's token, the Site key a hook is relayed with and the address the
 * transport host saw, and the marks of the door a request came in by. No Add-on sees them.
 */
const CORE_HEADERS = new Set<string>([
  PHIS_MEMBER_TOKEN_HEADER,
  PHIS_RELAY_TOKEN_HEADER,
  PHIS_TRANSPORT_ADDRESS_HEADER,
  PHIS_PUBLIC_PROXY_HEADER,
  PHIS_TRANSPORT_DOOR_HEADER,
]);

/** Whether Core withholds a header from an Add-on's `headers` (client, forwarding and cookie headers). */
export function isPhisClientHeader(name: string) {
  const lower = name.toLowerCase();
  return CLIENT_HEADERS.has(lower) || lower.startsWith("sec-ch-ua") || lower.startsWith("x-forwarded-");
}

/** The headers of a request without those that speak of the client. */
export function withoutPhisClientHeaders(headers: Headers) {
  const kept = new Headers();
  headers.forEach((value, name) => {
    if (!isPhisClientHeader(name) && !CORE_HEADERS.has(name.toLowerCase())) kept.append(name, value);
  });
  return kept;
}

const PLATFORM_HINTS: Record<string, PhisClientPlatform> = {
  android: "android",
  "chrome os": "chromeos",
  "chromium os": "chromeos",
  ios: "ios",
  linux: "linux",
  macos: "macos",
  windows: "windows",
};

const PLATFORM_BY_OPERATING_SYSTEM: Record<string, PhisClientPlatform> = {
  iOS: "ios",
  iPadOS: "ios",
  Android: "android",
  ChromeOS: "chromeos",
  Windows: "windows",
  macOS: "macos",
  Linux: "linux",
};

export function readPlatform(hint: string | null, userAgent: string): PhisClientPlatform {
  if (hint !== null) {
    // A structured-header string: `"macOS"`. `"Unknown"` and anything unfamiliar is `other`.
    return PLATFORM_HINTS[hint.trim().replace(/^"|"$/gu, "").toLowerCase()] ?? "other";
  }
  const system = readUserAgentOperatingSystem(userAgent);
  return (system ? PLATFORM_BY_OPERATING_SYSTEM[system] : undefined) ?? "other";
}

/** `de-ch`, `DE_CH`, `zh-hans-cn` as BCP 47 spells them: `de-CH`, `zh-Hans-CN`. Null for what is no tag. */
function spellLanguageTag(tag: string) {
  const parts = tag.trim().replace(/_/gu, "-").split("-");
  if (parts.length === 0 || !parts.every((part) => /^[A-Za-z0-9]{1,8}$/u.test(part)) || !/^[A-Za-z]{2,3}$/u.test(parts[0]!)) {
    return null;
  }
  return parts.map((part, index) => {
    if (index === 0) return part.toLowerCase();
    if (part.length === 4 && /^[A-Za-z]+$/u.test(part)) return part[0]!.toUpperCase() + part.slice(1).toLowerCase();
    if (part.length === 2 && /^[A-Za-z]+$/u.test(part)) return part.toUpperCase();
    return part.toLowerCase();
  }).join("-");
}

function readLanguages(header: string | null) {
  const seen = new Set<string>();
  for (const tag of parsePhiAcceptLanguage(header)) {
    const spelled = spellLanguageTag(tag);
    if (spelled) seen.add(spelled);
    if (seen.size >= PHIS_CLIENT_LANGUAGES_MAX) break;
  }
  return [...seen];
}

/**
 * The client of a request, limited to the fields an Add-on's manifest asked for (`requestContext`).
 *
 * The address is the one `readPhiClientIp` counts from the right through the trusted proxies. Null where it
 * has none -- no trusted proxy, a chain shorter than the hops claimed -- because then the headers are not known to be a
 * visitor's: a Site rendering a page calls Core with its own User-Agent and no forwarding header, and that
 * must never pass for a visitor's. Nothing is stored. `GlobalPrivacyControl` is delivered whatever was
 * asked, as it protects the visitor.
 */
export function readPhisAddonClient(
  request: { headers: Headers },
  fields: readonly PhisClientField[],
): PhisAddonClient | null {
  const ip = readPhiClientIp(request);
  if (ip === null) return null;

  const wants = (field: PhisClientField) => fields.includes(field);
  const headers = request.headers;
  const userAgent = (headers.get("user-agent") ?? "").slice(0, PHIS_CLIENT_USER_AGENT_MAX_LENGTH);
  let flags = headers.get("sec-gpc")?.trim() === "1" ? PhisClientFlag.GlobalPrivacyControl : 0;

  let platform: PhisClientPlatform | null = null;
  if (wants("platform")) {
    platform = readPlatform(headers.get("sec-ch-ua-platform"), userAgent);
    const mobileHint = headers.get("sec-ch-ua-mobile")?.trim();
    if (mobileHint === "?1" || (mobileHint === undefined && /\bMobi/u.test(userAgent))) {
      flags |= PhisClientFlag.Mobile;
    }
  }

  return {
    ip: wants("ip") ? ip : null,
    userAgent: wants("userAgent") && userAgent ? userAgent : null,
    platform,
    languages: wants("languages") ? readLanguages(headers.get("accept-language")) : [],
    flags,
  };
}
