import { describe, expect, it } from "vitest";

import { findPhisAreaContentPatch } from "./area-set";

describe("an area set patch of a Widget's content", () => {
  const tree = {
    contentWidgets: [
      { id: "w", config: {}, contentBinding: { storage: "text", sourceField: "text" } },
      { id: "preset", config: { text: "Shipped" }, contentBinding: { storage: "text", sourceField: "text" } },
    ],
  };
  const area = { tree, content: { w: { storage: "text", value: "Live" } } };

  it("is named, where the Widget has content of its own", () => {
    expect(findPhisAreaContentPatch(area, "w", { text: "x" })).toBe("text");
    expect(findPhisAreaContentPatch(area, "w", { text: null })).toBe("text");
  });

  it("is none for another field, another node, or a preset node nothing was written for", () => {
    expect(findPhisAreaContentPatch(area, "w", { gap: 8 })).toBeNull();
    expect(findPhisAreaContentPatch(area, "region:w", { text: "x" })).toBeNull();
    expect(findPhisAreaContentPatch(area, "preset", { text: "x" })).toBeNull();
  });
});
