import { describe, expect, it } from "vitest";

import { phiCanonicalJson } from "./canonical-json";

describe("canonical JSON", () => {
  it("sorts keys at every depth and reads undefined as null", () => {
    expect(phiCanonicalJson({ b: [{ d: 1, c: undefined }], a: "x" })).toBe('{"a":"x","b":[{"c":null,"d":1}]}');
  });
});
