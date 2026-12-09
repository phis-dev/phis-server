import { describe, expect, it } from "vitest";

import { buildAddonTranslationContext } from "./translation-context";

describe("buildAddonTranslationContext", () => {
  it("is the bare Add-on id without a context", () => {
    for (const context of [undefined, null, "", "   ", "\t\n"]) {
      expect(buildAddonTranslationContext("@phis/shop", context), String(context)).toBe("@phis/shop");
    }
  });

  it("puts the id in front of a context", () => {
    expect(buildAddonTranslationContext("@phis/shop", "category title")).toBe("@phis/shop: category title");
  });

  it("refuses a leading [", () => {
    expect(() => buildAddonTranslationContext("@phis/shop", "[html]x")).toThrow(/\[/);
  });

  it("checks the 128 characters against the final string", () => {
    const id = "@phis/shop";
    const fits = "x".repeat(128 - id.length - 2);
    expect(buildAddonTranslationContext(id, fits)).toHaveLength(128);
    expect(() => buildAddonTranslationContext(id, `${fits}x`)).toThrow(/128/);
  });
});
