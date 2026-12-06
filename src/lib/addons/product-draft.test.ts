import { describe, expect, it } from "vitest";

import { PhisProductFlag } from "@phis/contracts/products";

import { isPhisProductId, isPhisProductKey, normalizePhisProductDraft, splitPhisProductId } from "./product-draft.ts";

const base = { key: "pro", type: "licence", title: "Pro", summary: "One year" };

describe("a product's id and key", () => {
  it("reads the grammar", () => {
    expect(isPhisProductId("@acme/licenses:pro-1y.eu")).toBe(true);
    for (const bad of ["acme/licenses:pro", "@acme:pro", "@acme/licenses", "@acme/licenses:Pro", "@acme/licenses:1pro", 3, null]) {
      expect(isPhisProductId(bad), String(bad)).toBe(false);
    }
    expect(splitPhisProductId("@acme/licenses:pro")).toEqual({ supplier: "@acme/licenses", key: "pro" });
  });

  it("limits a key to 96 characters", () => {
    expect(isPhisProductKey("a".repeat(96))).toBe(true);
    expect(isPhisProductKey("a".repeat(97))).toBe(false);
    expect(isPhisProductId(`@acme/licenses:${"a".repeat(97)}`)).toBe(false);
    expect(isPhisProductKey("Pro")).toBe(false);
    expect(isPhisProductKey("")).toBe(false);
  });

  it("holds a whole id within PHIS_PRODUCT_ID_MAX, whatever its halves allow", () => {
    const key = "a".repeat(96);
    const supplier = (length: number) => `@acme/${"s".repeat(length - "@acme/".length)}`;
    expect(isPhisProductId(`${supplier(255 - 1 - 96)}:${key}`)).toBe(true);
    // Each half within its own bound, together one character too long.
    expect(isPhisProductId(`${supplier(255 - 96)}:${key}`)).toBe(false);
    expect(isPhisProductId(`${supplier(255)}:${key}`)).toBe(false);
    // Such a product is refused when it is registered.
    expect(() => normalizePhisProductDraft({ ...base, key }, `${supplier(255 - 96)}:${key}` as `@${string}/${string}:${string}`))
      .toThrow(/at most 255 characters/);
    expect(normalizePhisProductDraft({ ...base, key }, `${supplier(255 - 1 - 96)}:${key}` as `@${string}/${string}:${string}`).key).toBe(key);
  });
});

describe("a product draft", () => {
  it("fills the defaults in", () => {
    expect(normalizePhisProductDraft(base)).toEqual({
      ...base, publisher: null, description: "", link: null, sourceLocale: null, imageAssetId: null, iconAssetId: null, gallery: [], sale: "own", referralUrl: null, flags: 0, parts: [],
    });
  });

  it("takes a link to a Page or an https address with a trimmed label, and refuses a label without a target", () => {
    const external = { kind: "external" as const, href: "https://example.com/app" };
    expect(normalizePhisProductDraft({ ...base, link: { target: external, label: "  Get it " } }).link).toEqual({ target: external, label: "Get it" });
    expect(normalizePhisProductDraft({ ...base, link: { target: external } }).link).toEqual({ target: external, label: "" });
    expect(normalizePhisProductDraft({ ...base, link: null }).link).toBeNull();
    expect(() => normalizePhisProductDraft({ ...base, link: { label: "Alone" } as never })).toThrow(/without a target/u);
    expect(() => normalizePhisProductDraft({ ...base, link: { target: { kind: "external", href: "http://example.com" } } })).toThrow(/https/u);
    expect(() => normalizePhisProductDraft({ ...base, link: { target: external, label: "x".repeat(81) } })).toThrow(/80/u);
    expect(() => normalizePhisProductDraft({ ...base, link: { target: external, label: "a\u0007b" } })).toThrow(/control/u);
    expect(() => normalizePhisProductDraft({ ...base, link: { target: external, extra: 1 } as never })).toThrow(/unknown property/u);
  });

  it("takes a Markdown description with its line breaks and tabs, and refuses one too long or with control characters", () => {
    const description = "## Features\n\n- Fast\r\n\t- Small";
    expect(normalizePhisProductDraft({ ...base, description }).description).toBe(description);
    expect(normalizePhisProductDraft({ ...base, description: "x".repeat(20000) }).description).toHaveLength(20000);
    expect(() => normalizePhisProductDraft({ ...base, description: "x".repeat(20001) })).toThrow(/description/);
    expect(() => normalizePhisProductDraft({ ...base, description: "bell\u0007" })).toThrow(/description/);
    expect(() => normalizePhisProductDraft({ ...base, description: 3 as never })).toThrow(/description/);
  });

  it("takes a gallery of Asset ids in its order, and refuses one named twice, a bad id or more than 20", () => {
    expect(normalizePhisProductDraft({ ...base, gallery: [9, 3, 5] }).gallery).toEqual([9, 3, 5]);
    expect(() => normalizePhisProductDraft({ ...base, gallery: [3, 3] })).toThrow(/twice/);
    expect(() => normalizePhisProductDraft({ ...base, gallery: [0] })).toThrow(/gallery/);
    expect(() => normalizePhisProductDraft({ ...base, gallery: ["3"] as never })).toThrow(/gallery/);
    expect(() => normalizePhisProductDraft({ ...base, gallery: Array.from({ length: 21 }, (_, index) => index + 1) })).toThrow(/at most 20/);
  });

  it("asks a referral for an https address, and keeps no address otherwise", () => {
    expect(() => normalizePhisProductDraft({ ...base, sale: "referral" })).toThrow(/referralUrl/);
    expect(() => normalizePhisProductDraft({ ...base, sale: "referral", referralUrl: "http://acme.example/shop" })).toThrow(/https/);
    expect(() => normalizePhisProductDraft({ ...base, sale: "referral", referralUrl: "not a url" })).toThrow(/https/);
    expect(normalizePhisProductDraft({ ...base, sale: "referral", referralUrl: "https://acme.example/shop" }).referralUrl).toBe("https://acme.example/shop");
    expect(normalizePhisProductDraft({ ...base, sale: "own", referralUrl: "https://acme.example/shop" }).referralUrl).toBeNull();
    expect(normalizePhisProductDraft({ ...base, sale: "payout", referralUrl: "https://acme.example/shop" }).referralUrl).toBeNull();
  });

  it("refuses what a bundle may not be", () => {
    const part = "@acme/licenses:part";
    expect(normalizePhisProductDraft({ ...base, parts: [part] }).parts).toEqual([part]);
    expect(() => normalizePhisProductDraft({ ...base, parts: [part, part] })).toThrow(/twice/);
    expect(() => normalizePhisProductDraft({ ...base, parts: ["part"] as never })).toThrow(/parts/);
    expect(() => normalizePhisProductDraft({ ...base, parts: ["@acme/licenses:pro"] }, "@acme/licenses:pro")).toThrow(/part of itself/);
    expect(() => normalizePhisProductDraft({ ...base, flags: PhisProductFlag.Counted, parts: [part] })).toThrow(/not counted/);
  });

  it("takes the supplier's flags, none when absent, and refuses Core's bits", () => {
    expect(normalizePhisProductDraft({ ...base, flags: PhisProductFlag.AccountRequired }).flags).toBe(PhisProductFlag.AccountRequired);
    expect(normalizePhisProductDraft(base).flags).toBe(0);
    expect(normalizePhisProductDraft({ ...base, flags: PhisProductFlag.Free | PhisProductFlag.Counted }).flags)
      .toBe(PhisProductFlag.Free | PhisProductFlag.Counted);
    expect(() => normalizePhisProductDraft({ ...base, flags: PhisProductFlag.Released })).toThrow(/flags/);
    expect(() => normalizePhisProductDraft({ ...base, flags: PhisProductFlag.Supplied })).toThrow(/flags/);
    expect(() => normalizePhisProductDraft({ ...base, flags: "yes" as never })).toThrow(/flags/);
    expect(() => normalizePhisProductDraft({ ...base, free: true } as never)).toThrow(/free is no longer read/);
    expect(() => normalizePhisProductDraft({ ...base, counted: false } as never)).toThrow(/counted is no longer read/);
  });

  it("refuses the wrong shapes", () => {
    expect(() => normalizePhisProductDraft({ ...base, key: "Pro" })).toThrow(/key/);
    expect(() => normalizePhisProductDraft({ ...base, sale: "gift" as never })).toThrow(/sale/);
    expect(() => normalizePhisProductDraft({ ...base, title: "" })).toThrow(/title/);
    expect(() => normalizePhisProductDraft({ ...base, type: "x".repeat(65) })).toThrow(/type/);
    expect(() => normalizePhisProductDraft({ ...base, flags: 1.5 })).toThrow(/flags/);
    expect(() => normalizePhisProductDraft({ ...base, imageAssetId: 0 })).toThrow(/imageAssetId/);
    expect(() => normalizePhisProductDraft({ ...base, iconAssetId: 1.5 })).toThrow(/iconAssetId/);
    expect(() => normalizePhisProductDraft({ ...base, iconAssetId: -2 })).toThrow(/iconAssetId/);
    expect(() => normalizePhisProductDraft({ ...base, publisher: "" })).toThrow(/publisher/);
    expect(normalizePhisProductDraft({ ...base, publisher: "acme", imageAssetId: 4, iconAssetId: 5, summary: "" }))
      .toMatchObject({ publisher: "acme", imageAssetId: 4, iconAssetId: 5, summary: "" });
  });
});
