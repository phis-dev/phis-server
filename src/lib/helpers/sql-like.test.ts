import { describe, expect, it } from "vitest";

import { phiLikePattern } from "./sql-like";

describe("a search term in a LIKE pattern", () => {
  it("names %, _ and the backslash literally", () => {
    expect(phiLikePattern("a_b%c\\d")).toBe("%a\\_b\\%c\\\\d%");
  });
});
