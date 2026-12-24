import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/config", () => ({
  getPhisConfigSync: () => ({ auth: { transactionEncryptionKey: "11".repeat(32) } }),
}));

import { PHIS_EMAIL_PROOF_CODE_DIGITS } from "@phis/contracts/email-proof";

import type { PhiEmailProofCounts } from "@/db/email-proofs";
import { readAccessBurstAddressKey } from "@/lib/access-records/normalize";
import { createPhiEmailCode, isSamePhiEmailCode, PHI_EMAIL_CODE_DIGITS } from "@/lib/email-code-digits";

import { normalizePhiEmailProofAddress } from "./address";
import { phiMailLineReadsAsLink } from "./mail-line";
import { digestPhiEmailProof, judgePhiEmailProofLimits, phiEmailProofCountingAddress } from "./service";
import { readPhiEmailProofVisitorAddress } from "./visitor";

const hex = (...args: Parameters<typeof digestPhiEmailProof>) => digestPhiEmailProof(...args).toString("hex");

describe("the digits of an e-mail code", () => {
  it("are six, padded, and as many as the contract says", () => {
    expect(PHI_EMAIL_CODE_DIGITS).toBe(PHIS_EMAIL_PROOF_CODE_DIGITS);
    for (let index = 0; index < 50; index += 1) expect(createPhiEmailCode()).toMatch(/^\d{6}$/u);
  });

  it("compare without spaces and take nothing that is no text", () => {
    expect(isSamePhiEmailCode(" 012 345 ", "012345")).toBe(true);
    expect(isSamePhiEmailCode("012346", "012345")).toBe(false);
    expect(isSamePhiEmailCode("01234", "012345")).toBe(false);
    expect(isSamePhiEmailCode(12345, "012345")).toBe(false);
  });
});

describe("email proof digests", () => {
  it("differ for every part, also for parts that would join to the same text", () => {
    const base = ["slot", 1, "@a/b", "checkout", "subject", "me@example.com"] as const;
    const all = new Set([
      hex(...base),
      hex("slot", 2, "@a/b", "checkout", "subject", "me@example.com"),
      hex("slot", 1, "@a/c", "checkout", "subject", "me@example.com"),
      hex("slot", 1, "@a/b", "checkoux", "subject", "me@example.com"),
      hex("slot", 1, "@a/b", "checkout", "subjecx", "me@example.com"),
      hex("slot", 1, "@a/b", "checkout", "subject", "mx@example.com"),
      hex("slot", 1, "@a/b", "checkouts", "ubject", "me@example.com"),
      hex("address", 1, "@a/b", "checkout", "subject", "me@example.com"),
    ]);
    expect(all.size).toBe(8);
    expect(hex(...base)).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("count +tag variants as one mailbox and IPv6 by its /64", () => {
    expect(phiEmailProofCountingAddress("me+1@example.com")).toBe("me@example.com");
    expect(phiEmailProofCountingAddress("me+2+x@example.com")).toBe("me@example.com");
    expect(phiEmailProofCountingAddress("me@example.com")).toBe("me@example.com");
    expect(readAccessBurstAddressKey("2001:db8:1:2::1")).toBe(readAccessBurstAddressKey("2001:db8:1:2:ffff::9"));
  });

});

const NOTHING: PhiEmailProofCounts = {
  siteDay: 0, siteFailedDay: 0, siteFailedOldest: null, addressDay: 0, pairDay: 0, clientDay: 0, clientHour: 0,
  siteOldest: null, addressOldest: null, pairOldest: null, clientOldest: null, clientHourOldest: null,
};

describe("email proof limits", () => {
  const now = new Date("2026-01-02T10:07:00.000Z");
  const at = (text: string) => new Date(text);
  const judge = (counts: Partial<PhiEmailProofCounts>, siteLimit = 500) =>
    judgePhiEmailProofLimits({ ...NOTHING, ...counts }, siteLimit, now);

  it("lets through what is under every limit and stops each at its edge", () => {
    expect(judge({ siteDay: 499, addressDay: 11, pairDay: 5, clientDay: 99, clientHour: 19 })).toBeNull();
    const oldest = at("2026-01-02T09:59:00.000Z");
    expect(judge({ addressDay: 12, addressOldest: oldest })?.limit).toBe("address");
    expect(judge({ pairDay: 6, pairOldest: oldest })?.limit).toBe("client-address");
    expect(judge({ clientHour: 20, clientHourOldest: oldest })?.limit).toBe("client");
    expect(judge({ clientDay: 100, clientOldest: oldest })?.limit).toBe("client");
    expect(judge({ siteDay: 500, siteOldest: oldest })?.limit).toBe("site");
    expect(judge({ siteFailedDay: 499, siteFailedOldest: oldest })).toBeNull();
    expect(judge({ siteFailedDay: 500, siteFailedOldest: oldest })?.limit).toBe("site-failed");
    expect(judge({}, 0)).toEqual({ limit: "site", retryAfterSeconds: 3600 });
  });

  it("answers the latest of the limits hit, rounded up to a full quarter of an hour", () => {
    // Free at 10:59 by the hour's limit: told as 11:00.
    expect(judge({ clientHour: 20, clientHourOldest: at("2026-01-02T09:59:00.000Z") }))
      .toEqual({ limit: "client", retryAfterSeconds: 53 * 60 });
    expect(judge({
      clientHour: 20, clientHourOldest: at("2026-01-02T09:59:00.000Z"),
      addressDay: 12, addressOldest: at("2026-01-01T12:01:00.000Z"),
    })).toEqual({ limit: "address", retryAfterSeconds: (12 * 60 + 15 - (10 * 60 + 7)) * 60 });
  });
});

describe("the one address email-proof:v1 keys by and mails to", () => {
  it.each([
    ["me@example.com", "me@example.com"],
    ["  Me@Example.COM ", "me@example.com"],
    ["me+order.1@example.com", "me+order.1@example.com"],
    ["m.e@example.co.uk", "m.e@example.co.uk"],
    ["o'brien_x-y@sub-domain.example.org", "o'brien_x-y@sub-domain.example.org"],
    ["user=tag&x!#$%*/?^{|}~@example.com", "user=tag&x!#$%*/?^{|}~@example.com"],
    ["rené@example.com", "rené@example.com"],
    ["rene\u0301@example.com", "rené@example.com"],
    ["me@bücher.example", "me@xn--bcher-kva.example"],
    ["me@BÜCHER.example", "me@xn--bcher-kva.example"],
    ["me@xn--bcher-kva.example", "me@xn--bcher-kva.example"],
    ["δοκιμή@παράδειγμα.ελ", "δοκιμή@xn--hxajbheg2az3al.xn--qxam"],
    // Compatibility spellings of a domain are the domain.
    ["me@ｅxample.com", "me@example.com"],
    ["me@example.ⓒom", "me@example.com"],
    ["me@sub。example.com", "me@sub.example.com"],
  ])("takes %j as %j", (typed, address) => {
    expect(normalizePhiEmailProofAddress(typed)).toBe(address);
    expect(normalizePhiEmailProofAddress(address)).toBe(address);
  });

  it.each([
    "", "me", "@example.com", "me@", "me@example", "me@localhost", "me@127.0.0.1", "me@example.123", "me@[127.0.0.1]",
    "a b@example.com", "me@exa mple.com", "me@example.com,", "me@example.com;", "(x)me@example.com", "me(x)@example.com",
    "<me@example.com>", "me@@example.com", "a@b@example.com", "me@example.com.", "me@example.com。", "me@.example.com",
    "me@ex..com", ".me@example.com", "me.@example.com", "m..e@example.com", "\"me\"@example.com", "\"a b\"@example.com",
    "me\\@example.com", "=?utf-8?q?me?=@example.com", "me@ex%61mple.com", "me@example.com/x", "me@example.com?x",
    "me@example.com#x", "me@-example.com", "me@exa_mple.com", "me@xn--a.com",
    // Punycode of a name with a soft hyphen or fullwidth letters in it: no second spelling of a domain.
    "me@xn--example-mka.com", "me@xn--xample-hy68a.com", "me\u0000@example.com",
    "ｍｅ@example.com", "me＠example.com", "me⠀@example.com", "me\u00ad@example.com",
    `${"a".repeat(65)}@example.com`, `me@${"a".repeat(2000)}.com`,
  ])("refuses %j", (typed) => {
    expect(normalizePhiEmailProofAddress(typed)).toBeNull();
  });

  it("gives fifty spellings with something invisible in them no key of their own", () => {
    const invisible = ["\u00ad", "\u200b", "\u200c", "\u200d", "\u2060", "\u034f", "\ufe0f", "\ufeff", "\u180e", "\u{e0041}"];
    const keys = new Set<string | null>();
    for (let count = 1; count <= 50; count += 1) {
      for (const character of invisible) {
        keys.add(normalizePhiEmailProofAddress(`me@ex${character.repeat(count)}ample.com`));
        keys.add(normalizePhiEmailProofAddress(`m${character.repeat(count)}e@example.com`));
      }
    }
    expect([...keys]).toEqual([null]);
  });

  it("hands the mailer what it counted: nodemailer's envelope is the canonical address", async () => {
    const { createTransport } = await import("nodemailer");
    const transport = createTransport({ streamTransport: true, buffer: true });
    const delivered = async (to: string) => (await transport.sendMail({ from: "no-reply@example.net", to, text: "x" })).envelope.to;
    const printable = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index));
    const typed = printable.flatMap((c) => [`${c}me@example.com`, `me${c}@example.com`, `m${c}e@example.com`,
      `me@${c}example.com`, `me@ex${c}ample.com`, `me@example.com${c}`]);
    for (const address of new Set(typed.map(normalizePhiEmailProofAddress))) {
      if (address !== null) expect(await delivered(address), address).toEqual([address]);
    }
    expect(await delivered("me@xn--bcher-kva.example")).toHaveLength(1);
  });
});

describe("the visitor of a route", () => {
  const request = (forwarded: string | null) => ({
    headers: new Headers(forwarded === null ? {} : { "x-forwarded-for": forwarded }),
  });
  const one = "203.0.113.9";
  const two = "203.0.113.9, 198.51.100.1";

  it.each([
    ["0", one, one, null], ["1", one, one, one], ["2", one, one, null],
    ["0", two, null, null], ["1", two, "198.51.100.1", "198.51.100.1"], ["2", two, "203.0.113.9", "203.0.113.9"],
  ])("with TRUST_PROXY %s and %j is %j relayed by a Site, %j otherwise", (depth, forwarded, relayed, direct) => {
    vi.stubEnv("TRUST_PROXY", depth);
    expect(readPhiEmailProofVisitorAddress(request(forwarded), true)).toBe(relayed);
    expect(readPhiEmailProofVisitorAddress(request(forwarded), false)).toBe(direct);
    vi.unstubAllEnvs();
  });

  it("is no address where the header holds none", () => {
    expect(readPhiEmailProofVisitorAddress(request(null), true)).toBeNull();
    expect(readPhiEmailProofVisitorAddress(request("203.0.113.9:5123"), true)).toBeNull();
    expect(readPhiEmailProofVisitorAddress(request("unknown"), true)).toBeNull();
    expect(readPhiEmailProofVisitorAddress(request("2001:db8::1"), true)).toBe("2001:db8::1");
  });
});

describe("a mail line that reads as a link", () => {
  it("is known by a domain, an address or a scheme", () => {
    for (const line of ["Pay at evil.example/x", "Write to help@evil.example", "See WWW.x", "https://x", "Call tel:123",
      "Go to 203.0.113.9 now", "Visit ｅvil．example", "See bücher.example"]) {
      expect(phiMailLineReadsAsLink(line), line).toBe(true);
    }
    for (const line of ["You need it to finish your order.", "You'll need it, e.g. for the order no. 5.",
      "Sie brauchen ihn z.B. für die Bestellung.", "注文を完了するために必要です。次へ"]) {
      expect(phiMailLineReadsAsLink(line), line).toBe(false);
    }
  });
});
