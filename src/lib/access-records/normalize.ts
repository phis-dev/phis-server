import { createHmac } from "node:crypto";
import { isIP } from "node:net";

import { isbotMatch } from "isbot";

import {
  PHIS_ACCESS_PATH_MAX_LENGTH,
  PHIS_ACCESS_USER_AGENT_MAX_LENGTH,
  PhisAccessAgentKind,
  PhisAccessDevice,
  PhisAccessFieldBit,
  PhisAccessRecordFlag,
  type PhisAccessAgentKindValue,
  type PhisAccessDeviceValue,
} from "@phis/contracts/access-log";
import type { PhisClientPlatform } from "@phis/contracts/addon";

import { readPlatform } from "../addons/client-context.ts";
import { summarizeUserAgent } from "../site-auth/user-agent-summary.ts";

/**
 * What Core makes of a page request a source reported (`access-log:v1`, SERVER_ADDONS.md): the shape of one
 * stored record, built from the raw statement of the source. Pure. The address is read here and nowhere
 * after: of it only the network prefix and the keyed visitor hash leave this module, and only where a
 * grant asks for them and the client did not send Global Privacy Control.
 */

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** Clients that are command-line tools or libraries rather than a person's browser or a crawler. */
const TOOL_PATTERN = /\b(?:curl|wget|httpie|python-requests|python-urllib|aiohttp|go-http-client|libwww-perl|java\/|apache-httpclient|okhttp|axios|node-fetch|undici|postmanruntime|insomnia|restsharp)\b/iu;
/** Uptime and health checkers. Asked before the bot list, because most of them are on it. */
const MONITOR_PATTERN = /\b(?:uptimerobot|pingdom|statuscake|betteruptime|better stack|site24x7|nagios|zabbix|datadog|newrelic|checkly|healthcheck|monitis|freshping|updown\.io|hetrixtools)\b/iu;

const BROWSER_VERSION: Readonly<Record<string, RegExp>> = {
  Edge: /\bEdg(?:e|A|iOS)?\/(\d+)/u,
  Opera: /\b(?:OPR|Opera)\/(\d+)/u,
  "Samsung Internet": /\bSamsungBrowser\/(\d+)/u,
  Vivaldi: /\bVivaldi\/(\d+)/u,
  "Yandex Browser": /\bYaBrowser\/(\d+)/u,
  Firefox: /\b(?:Firefox|FxiOS)\/(\d+)/u,
  Chrome: /\b(?:Chrome|CriOS|Chromium)\/(\d+)/u,
  Safari: /\bVersion\/(\d+)/u,
};

export type PhisAccessNormalizeContext = {
  siteHostname: string;
  /** The grants' union: which optional fields get stored (`PhisAccessFieldBit`). */
  storeFields: number;
  /** Salt by UTC day (`YYYY-MM-DD`), for the days the batch covers; only read where `visitorKey` is stored. */
  saltFor: (day: string) => Buffer | null;
  siteId: number;
};

export type PhisAccessNormalized = {
  ts: number;
  method: string;
  path: string;
  status: number | null;
  locale: string | null;
  language: string | null;
  referrerHost: string | null;
  agentKind: PhisAccessAgentKindValue;
  browser: string;
  browserMajor: number | null;
  platform: PhisClientPlatform | null;
  device: PhisAccessDeviceValue;
  botName: string | null;
  flags: number;
  ipPrefix: string | null;
  visitorKey: string | null;
  userAgent: string | null;
  /** The address as the source reported it. For the burst count in memory; never stored, never returned. */
  address: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  return value.length > max ? value.slice(0, max) : value;
}

/** The host of an address or `Host` header, lowercase, without port or trailing dot. */
export function readAccessHost(value: string): string {
  let host = value.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end > 0 ? host.slice(0, end + 1) : host;
  }
  const colon = host.lastIndexOf(":");
  if (colon > 0 && host.indexOf(":") === colon) host = host.slice(0, colon);
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

/** IPv4 as `a.b.c.0/24`, IPv6 as its first 48 bits in compressed form, `null` for anything that is no address. */
export function readAccessIpPrefix(address: string): string | null {
  const text = address.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(text);
  const candidate = mapped ? mapped[1]! : text;
  const kind = isIP(candidate);
  if (kind === 4) {
    const parts = candidate.split(".");
    return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  if (kind !== 6) return null;
  const groups = expandIpv6(candidate);
  if (!groups) return null;
  const head = groups.slice(0, 3).map((group) => group.toString(16));
  return `${head.join(":")}::/48`;
}

/**
 * What the burst count calls one address: an IPv4 address as it is, an IPv6 one by its /64 -- a subscriber
 * is given a whole /64 and rotates inside it freely, so counting full addresses would never see one
 * client. Only called with an address that passed `isIP`.
 */
export function readAccessBurstAddressKey(address: string): string {
  const text = address.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(text);
  const candidate = mapped ? mapped[1]! : text;
  if (isIP(candidate) !== 6) return candidate;
  const groups = expandIpv6(candidate);
  return groups ? `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64` : candidate;
}

function expandIpv6(address: string): number[] | null {
  let text = address.split("%")[0]!;
  // An embedded IPv4 tail takes two groups.
  const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(text);
  if (tail) {
    const high = (Number(tail[1]) << 8) | Number(tail[2]);
    const low = (Number(tail[3]) << 8) | Number(tail[4]);
    text = `${text.slice(0, tail.index)}${high.toString(16)}:${low.toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const read = (part: string) => (part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16)));
  const left = read(halves[0]!);
  const right = halves.length === 2 ? read(halves[1]!) : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...right];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

/** The daily pseudonymous key: 16 bytes of HMAC-SHA256(day salt; Site, whole address, User-Agent), as hex. */
export function computeAccessVisitorKey(salt: Buffer, siteId: number, address: string, userAgent: string): string {
  return createHmac("sha256", salt).update(`${siteId}\n${address}\n${userAgent}`).digest().subarray(0, 16).toString("hex");
}

function readClassification(userAgent: string | null): {
  kind: PhisAccessAgentKindValue;
  browser: string;
  browserMajor: number | null;
  botName: string | null;
} {
  if (!userAgent) return { kind: PhisAccessAgentKind.Unknown, browser: "", browserMajor: null, botName: null };
  if (MONITOR_PATTERN.test(userAgent)) {
    return { kind: PhisAccessAgentKind.Monitor, browser: "", browserMajor: null, botName: null };
  }
  const bot = isbotMatch(userAgent);
  if (TOOL_PATTERN.test(userAgent) && !/bot|crawler|spider/iu.test(userAgent)) {
    return { kind: PhisAccessAgentKind.Tool, browser: "", browserMajor: null, botName: null };
  }
  if (bot !== null) {
    return { kind: PhisAccessAgentKind.Bot, browser: "", browserMajor: null, botName: readBotName(userAgent, bot) };
  }
  const browser = summarizeUserAgent(userAgent).browser;
  if (browser) {
    const major = BROWSER_VERSION[browser]?.exec(userAgent)?.[1];
    return {
      kind: PhisAccessAgentKind.Browser,
      browser,
      browserMajor: major ? Math.min(Number(major), 32767) : null,
      botName: null,
    };
  }
  return { kind: PhisAccessAgentKind.Unknown, browser: "", browserMajor: null, botName: null };
}

/** "Googlebot" out of `Mozilla/5.0 (compatible; Googlebot/2.1; +http://...)`, else what isbot matched. */
function readBotName(userAgent: string, matched: string): string {
  const named = /([A-Za-z0-9_.-]*(?:bot|crawler|spider|slurp|fetcher|scanner)[A-Za-z0-9_.-]*)/iu.exec(userAgent);
  return (named?.[1] ?? matched).slice(0, 64);
}

function readDevice(userAgent: string | null, platform: PhisClientPlatform | null): PhisAccessDeviceValue {
  if (!userAgent) return PhisAccessDevice.Unknown;
  if (/\biPad\b|\bTablet\b/u.test(userAgent) || (/\bAndroid\b/u.test(userAgent) && !/\bMobi/u.test(userAgent))) {
    return PhisAccessDevice.Tablet;
  }
  if (/\bMobi/u.test(userAgent) || /\b(?:iPhone|iPod)\b/u.test(userAgent)) return PhisAccessDevice.Mobile;
  if (platform === "windows" || platform === "macos" || platform === "linux" || platform === "chromeos") {
    return PhisAccessDevice.Desktop;
  }
  return PhisAccessDevice.Unknown;
}

function readReferrerHost(value: string | null, siteHost: string): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = readAccessHost(url.host).slice(0, 255);
  return host && host !== siteHost ? host : null;
}

function readPrimaryLanguage(value: string | null): string | null {
  if (!value) return null;
  const base = value.split(",")[0]!.split(";")[0]!.trim().split(/[-_]/u)[0]!.toLowerCase();
  return /^[a-z]{2,3}$/u.test(base) ? base : null;
}

/**
 * One record of a batch, as Core stores it -- or the reason it cannot be.
 *
 * `rejected`: malformed, or outside the time window. `foreign`: the host is not the Site's own.
 */
export function normalizePhiAccessRecord(
  raw: unknown,
  now: number,
  window: { pastMs: number; futureMs: number },
  context: PhisAccessNormalizeContext,
): { ok: true; record: PhisAccessNormalized } | { ok: false; reason: "rejected" | "foreign" } {
  if (!isRecord(raw)) return { ok: false, reason: "rejected" };
  const { ts, host, method, path, status, clientAddress, userAgent, language, referrer, gpc, navigation, locale } = raw;
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts < now - window.pastMs || ts > now + window.futureMs) {
    return { ok: false, reason: "rejected" };
  }
  if (typeof host !== "string" || typeof method !== "string" || typeof path !== "string" || !path.startsWith("/")) {
    return { ok: false, reason: "rejected" };
  }
  if (typeof gpc !== "boolean" || typeof navigation !== "boolean") return { ok: false, reason: "rejected" };
  if (status !== null && (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599)) {
    return { ok: false, reason: "rejected" };
  }
  const address = readText(clientAddress, 64);
  const agent = readText(userAgent, PHIS_ACCESS_USER_AGENT_MAX_LENGTH);
  const lang = readText(language, 64);
  const referer = readText(referrer, 2048);
  const siteLocale = readText(locale, 16);
  if (address === undefined || agent === undefined || lang === undefined || referer === undefined || siteLocale === undefined) {
    return { ok: false, reason: "rejected" };
  }
  const siteHost = readAccessHost(context.siteHostname);
  if (readAccessHost(host) !== siteHost) return { ok: false, reason: "foreign" };

  const cut = path.search(/[?#]/u);
  const pathname = (cut === -1 ? path : path.slice(0, cut)).slice(0, PHIS_ACCESS_PATH_MAX_LENGTH);
  const upper = method.toUpperCase();
  const classification = readClassification(agent || null);
  const platform = agent ? readPlatform(null, agent) : null;
  const device = readDevice(agent || null, platform);
  const verifiedAddress = address && isIP(address.replace(/^::ffff:/iu, "")) !== 0 ? address : null;

  let flags = 0;
  if (gpc) flags |= PhisAccessRecordFlag.GlobalPrivacyControl;
  if (navigation) flags |= PhisAccessRecordFlag.ClientNavigation;
  if (device === PhisAccessDevice.Mobile) flags |= PhisAccessRecordFlag.Mobile;

  const keep = (bit: number) => !gpc && (context.storeFields & bit) !== 0;
  let visitorKey: string | null = null;
  if (keep(PhisAccessFieldBit.visitorKey) && verifiedAddress) {
    const salt = context.saltFor(new Date(ts).toISOString().slice(0, 10));
    if (salt) visitorKey = computeAccessVisitorKey(salt, context.siteId, verifiedAddress, agent ?? "");
  }
  return {
    ok: true,
    record: {
      ts: Math.trunc(ts),
      method: METHODS.has(upper) ? upper : "OTHER",
      path: pathname,
      status: status as number | null,
      locale: siteLocale || null,
      language: readPrimaryLanguage(lang),
      referrerHost: readReferrerHost(referer, siteHost),
      agentKind: classification.kind,
      browser: classification.browser.slice(0, 32),
      browserMajor: classification.browserMajor,
      platform,
      device,
      botName: classification.botName,
      flags,
      ipPrefix: keep(PhisAccessFieldBit.ipPrefix) && verifiedAddress ? readAccessIpPrefix(verifiedAddress) : null,
      visitorKey,
      userAgent: keep(PhisAccessFieldBit.userAgent) && agent ? agent : null,
      address: verifiedAddress,
    },
  };
}

