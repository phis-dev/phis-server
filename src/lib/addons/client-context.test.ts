import { afterEach, describe, expect, it, vi } from "vitest";

import { PhisClientFlag, type PhisClientField } from "@phis/contracts/addon";

vi.mock("server-only", () => ({}));

import { isPhisClientHeader, readPhisAddonClient, withoutPhisClientHeaders } from "./client-context";

const ALL: PhisClientField[] = ["ip", "userAgent", "platform", "languages"];
const read = (headers: Record<string, string>, fields: PhisClientField[] = ALL) =>
  readPhisAddonClient({ headers: new Headers(headers) }, fields);

afterEach(() => { vi.unstubAllEnvs(); });

describe("the client of a request", () => {
  it("is null without a trusted proxy, with a chain shorter than the hops, and without a forwarded address", () => {
    vi.stubEnv("TRUST_PROXY", "0");
    expect(read({ "x-forwarded-for": "203.0.113.9", "user-agent": "x" })).toBeNull();
    vi.stubEnv("TRUST_PROXY", "2");
    expect(read({ "x-forwarded-for": "203.0.113.9", "user-agent": "x" })).toBeNull();
    vi.stubEnv("TRUST_PROXY", "1");
    expect(read({ "user-agent": "Next.js Site" })).toBeNull();
  });

  it("counts the address from the right, so an invented left entry does not count", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    expect(read({ "x-forwarded-for": "6.6.6.6, 203.0.113.9" })?.ip).toBe("203.0.113.9");
  });

  it("falls back to X-Real-IP only where there is no list", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    expect(read({ "x-real-ip": "198.51.100.4" })?.ip).toBe("198.51.100.4");
    expect(read({ "x-real-ip": "198.51.100.4", "x-forwarded-for": "203.0.113.9" })?.ip).toBe("203.0.113.9");
  });

  it("cuts the User-Agent at 512 characters", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    expect(read({ "x-forwarded-for": "203.0.113.9", "user-agent": "a".repeat(600) })?.userAgent).toHaveLength(512);
  });

  it.each([
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120", "windows"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605", "macos"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148", "ios"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537", "android"],
    ["Mozilla/5.0 (X11; Linux x86_64) Firefox/121", "linux"],
    ["Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/120", "chromeos"],
    ["curl/8.0", "other"],
  ])("reads the platform from %s", (userAgent, platform) => {
    vi.stubEnv("TRUST_PROXY", "1");
    expect(read({ "x-forwarded-for": "203.0.113.9", "user-agent": userAgent })?.platform).toBe(platform);
  });

  it("prefers the Sec-CH-UA-Platform hint and calls an unknown one other", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    const base = { "x-forwarded-for": "203.0.113.9", "user-agent": "Mozilla/5.0 (Windows NT 10.0)" };
    expect(read({ ...base, "sec-ch-ua-platform": "\"macOS\"" })?.platform).toBe("macos");
    expect(read({ ...base, "sec-ch-ua-platform": "\"Chrome OS\"" })?.platform).toBe("chromeos");
    expect(read({ ...base, "sec-ch-ua-platform": "\"Chromium OS\"" })?.platform).toBe("chromeos");
    expect(read({ ...base, "sec-ch-ua-platform": "\"Unknown\"" })?.platform).toBe("other");
  });

  it("flags Mobile from the hint or the User-Agent, only with platform asked for", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    const base = { "x-forwarded-for": "203.0.113.9" };
    expect(read({ ...base, "sec-ch-ua-mobile": "?1" })?.flags).toBe(PhisClientFlag.Mobile);
    expect(read({ ...base, "user-agent": "Mozilla/5.0 (Android) Mobile Safari" })?.flags).toBe(PhisClientFlag.Mobile);
    expect(read({ ...base, "user-agent": "Mozilla/5.0 (Android) Mobile Safari", "sec-ch-ua-mobile": "?0" })?.flags).toBe(0);
    expect(read({ ...base, "sec-ch-ua-mobile": "?1" }, ["ip"])?.flags).toBe(0);
  });

  it("orders the languages by weight, drops q=0 and *, keeps the region, and stops at 8", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    const base = { "x-forwarded-for": "203.0.113.9" };
    expect(read({ ...base, "accept-language": "en;q=0.5, de-ch, fr;q=0, *;q=0.1, zh_hans_cn;q=0.7" })?.languages)
      .toEqual(["de-CH", "zh-Hans-CN", "en"]);
    const many = Array.from({ length: 12 }, (_, index) => `x${String.fromCharCode(97 + index)};q=0.${9 - (index % 9)}`).join(",");
    expect(read({ ...base, "accept-language": "a1,b2,c3,d4,e5,f6,g7,h8,i9,j0" })?.languages.length).toBeLessThanOrEqual(8);
    expect(read({ ...base, "accept-language": many })?.languages.length).toBeLessThanOrEqual(8);
  });

  it("delivers GPC always and nothing else that was not asked for", () => {
    vi.stubEnv("TRUST_PROXY", "1");
    expect(read({
      "x-forwarded-for": "203.0.113.9", "user-agent": "Mozilla/5.0 (Windows NT 10.0)", "accept-language": "de", "sec-gpc": "1",
    }, [])).toEqual({ ip: null, userAgent: null, platform: null, languages: [], flags: PhisClientFlag.GlobalPrivacyControl });
    expect(read({ "x-forwarded-for": "203.0.113.9", "sec-gpc": "0" }, [])?.flags).toBe(0);
  });
});

describe("headers withheld from an Add-on", () => {
  it("names the client, forwarding and cookie headers, and keeps signatures and fetch metadata", () => {
    for (const name of ["User-Agent", "accept-language", "Sec-CH-UA-Platform", "sec-ch-ua", "referer", "dnt", "sec-gpc", "cookie", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"]) {
      expect(isPhisClientHeader(name)).toBe(true);
    }
    for (const name of ["stripe-signature", "x-github-event", "sec-fetch-site", "origin", "content-type"]) {
      expect(isPhisClientHeader(name)).toBe(false);
    }
    expect([...withoutPhisClientHeaders(new Headers({ cookie: "a=b", origin: "https://x" })).keys()]).toEqual(["origin"]);
  });
});
