import { describe, expect, it } from "vitest";
import { phisUuidParam } from "./uuid-param.mts";

describe("a caller's id as a uuid parameter", () => {
  it("passes an id as Core writes it and names no row otherwise", () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(phisUuidParam(id)).toBe(id);
    for (const other of [null, undefined, "", "payment-1", id.toUpperCase(), ` ${id}`]) expect(phisUuidParam(other)).toBeNull();
  });
});
