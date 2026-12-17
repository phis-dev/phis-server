import { describe, expect, it } from "vitest";

import { PhisAccessAgentKind, PhisAccessDevice, PhisAccessFieldBit, PhisAccessRecordFlag } from "@phis/contracts/access-log";

import { computeAccessVisitorKey, normalizePhiAccessRecord, readAccessBurstAddressKey, readAccessHost, readAccessIpPrefix } from "./normalize.ts";

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const WINDOW = { pastMs: 15 * 60_000, futureMs: 60_000 };
const SALT = Buffer.alloc(32, 7);

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

function input(extra: Record<string, unknown> = {}) {
  return {
    ts: NOW - 1000, host: "example.com", method: "get", path: "/de/about?utm=1#x", status: null,
    clientAddress: "203.0.113.77", userAgent: CHROME, language: "de-CH,de;q=0.9", referrer: "https://www.google.com/search?q=x",
    gpc: false, navigation: false, locale: "de", ...extra,
  };
}

function normalize(extra: Record<string, unknown> = {}, storeFields = 0) {
  return normalizePhiAccessRecord(input(extra), NOW, WINDOW, {
    siteHostname: "example.com", siteId: 3, storeFields, saltFor: () => SALT,
  });
}

describe("normalizePhiAccessRecord", () => {
  it("classes a browser and keeps nothing that identifies the visitor without a grant", () => {
    const result = normalize();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const record = result.record;
    expect(record).toMatchObject({
      method: "GET", path: "/de/about", language: "de", referrerHost: "www.google.com", locale: "de",
      agentKind: PhisAccessAgentKind.Browser, browser: "Chrome", browserMajor: 131, platform: "windows",
      device: PhisAccessDevice.Desktop, ipPrefix: null, visitorKey: null, userAgent: null, flags: 0,
    });
  });

  it("stores the prefix, the daily key and the User-Agent only for granted fields", () => {
    const all = PhisAccessFieldBit.ipPrefix | PhisAccessFieldBit.visitorKey | PhisAccessFieldBit.userAgent;
    const result = normalize({}, all);
    if (!result.ok) throw new Error("rejected");
    expect(result.record.ipPrefix).toBe("203.0.113.0/24");
    expect(result.record.visitorKey).toBe(computeAccessVisitorKey(SALT, 3, "203.0.113.77", CHROME));
    expect(result.record.visitorKey).toHaveLength(32);
    expect(result.record.userAgent).toBe(CHROME);
    // Another Site, another key.
    expect(computeAccessVisitorKey(SALT, 4, "203.0.113.77", CHROME)).not.toBe(result.record.visitorKey);
  });

  it("stores none of them for a client that sent Global Privacy Control, but still counts it", () => {
    const result = normalize({ gpc: true }, 7);
    if (!result.ok) throw new Error("rejected");
    expect(result.record).toMatchObject({ ipPrefix: null, visitorKey: null, userAgent: null });
    expect(result.record.flags & PhisAccessRecordFlag.GlobalPrivacyControl).not.toBe(0);
    expect(result.record.browser).toBe("Chrome");
  });

  it("reads bots, tools, monitors and phones", () => {
    const bot = normalize({ userAgent: GOOGLEBOT });
    if (!bot.ok) throw new Error("rejected");
    expect(bot.record.agentKind).toBe(PhisAccessAgentKind.Bot);
    expect(bot.record.botName).toBe("Googlebot");
    const tool = normalize({ userAgent: "curl/8.5.0" });
    if (!tool.ok) throw new Error("rejected");
    expect(tool.record.agentKind).toBe(PhisAccessAgentKind.Tool);
    const monitor = normalize({ userAgent: "Mozilla/5.0 (compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)" });
    if (!monitor.ok) throw new Error("rejected");
    expect(monitor.record.agentKind).toBe(PhisAccessAgentKind.Monitor);
    const phone = normalize({ userAgent: IPHONE, navigation: true });
    if (!phone.ok) throw new Error("rejected");
    expect(phone.record).toMatchObject({ platform: "ios", device: PhisAccessDevice.Mobile, browser: "Safari" });
    expect(phone.record.flags & PhisAccessRecordFlag.Mobile).not.toBe(0);
    expect(phone.record.flags & PhisAccessRecordFlag.ClientNavigation).not.toBe(0);
    const none = normalize({ userAgent: null });
    if (!none.ok) throw new Error("rejected");
    expect(none.record.agentKind).toBe(PhisAccessAgentKind.Unknown);
  });

  it("drops the Site's own host as referrer and unknown methods", () => {
    const result = normalize({ referrer: "https://example.com/de/", method: "BREW" });
    if (!result.ok) throw new Error("rejected");
    expect(result.record.referrerHost).toBeNull();
    expect(result.record.method).toBe("OTHER");
  });

  it("refuses another host as foreign and a stale or malformed record as rejected", () => {
    expect(normalize({ host: "other.example" })).toEqual({ ok: false, reason: "foreign" });
    expect(normalize({ host: "EXAMPLE.com:443" }).ok).toBe(true);
    expect(normalize({ ts: NOW - 16 * 60_000 })).toEqual({ ok: false, reason: "rejected" });
    expect(normalize({ ts: NOW + 2 * 60_000 })).toEqual({ ok: false, reason: "rejected" });
    expect(normalize({ path: "no-slash" })).toEqual({ ok: false, reason: "rejected" });
    expect(normalize({ gpc: "yes" })).toEqual({ ok: false, reason: "rejected" });
    expect(normalize({ status: 99 })).toEqual({ ok: false, reason: "rejected" });
    expect(normalize({ userAgent: 4 })).toEqual({ ok: false, reason: "rejected" });
    expect(normalizePhiAccessRecord("x", NOW, WINDOW, { siteHostname: "example.com", siteId: 1, storeFields: 0, saltFor: () => null }))
      .toEqual({ ok: false, reason: "rejected" });
  });

  it("keeps the status the Site set and cuts the path", () => {
    const result = normalize({ status: 404, path: `/${"a".repeat(2000)}` });
    if (!result.ok) throw new Error("rejected");
    expect(result.record.status).toBe(404);
    expect(result.record.path).toHaveLength(1024);
  });
});

describe("readAccessIpPrefix", () => {
  it("shortens IPv4 to /24 and IPv6 to /48", () => {
    expect(readAccessIpPrefix("198.51.100.200")).toBe("198.51.100.0/24");
    expect(readAccessIpPrefix("::ffff:198.51.100.200")).toBe("198.51.100.0/24");
    expect(readAccessIpPrefix("2001:db8:abcd:12:ffff::1")).toBe("2001:db8:abcd::/48");
    expect(readAccessIpPrefix("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(readAccessIpPrefix("::1")).toBe("0:0:0::/48");
    expect(readAccessIpPrefix("not an address")).toBeNull();
  });
});

describe("readAccessHost", () => {
  it("lowercases and drops port and trailing dot", () => {
    expect(readAccessHost("Example.COM.:8080")).toBe("example.com");
    expect(readAccessHost("[::1]:3000")).toBe("[::1]");
  });
});

describe("readAccessBurstAddressKey", () => {
  it("counts an IPv4 address as itself and an IPv6 one by its /64", () => {
    expect(readAccessBurstAddressKey("198.51.100.200")).toBe("198.51.100.200");
    expect(readAccessBurstAddressKey("::ffff:198.51.100.200")).toBe("198.51.100.200");
    expect(readAccessBurstAddressKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    // A client rotating inside its /64 is one key.
    expect(readAccessBurstAddressKey("2001:db8:1:2::1")).toBe(readAccessBurstAddressKey("2001:db8:1:2:ffff::9"));
    expect(readAccessBurstAddressKey("2001:db8:1:3::1")).not.toBe(readAccessBurstAddressKey("2001:db8:1:2::1"));
  });
});
