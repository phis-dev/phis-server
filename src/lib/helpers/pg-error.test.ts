import { describe, expect, it } from "vitest";

import { isPhiPgError } from "./pg-error";

describe("a PostgreSQL refusal", () => {
  it("is told by its code, and by the constraint where one is named", () => {
    const error = { code: "23505", constraint: "a_key" };

    expect(isPhiPgError(error, "23505")).toBe(true);
    expect(isPhiPgError(error, "23505", "a_key")).toBe(true);
    expect(isPhiPgError(error, "23505", "b_key")).toBe(false);
    expect(isPhiPgError(error, "23503")).toBe(false);
    expect(isPhiPgError(null, "23503")).toBe(false);
  });
});
