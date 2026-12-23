import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/config", () => ({ getPhisConfigSync: () => ({}) }));

import { checkFormSubmissionLimit } from "./form-submission-limit";

const from = (address?: string) => ({ headers: new Headers(address ? { "x-forwarded-for": address } : {}) });

describe("checkFormSubmissionLimit", () => {
  it("takes five an hour per e-mail address", async () => {
    for (let count = 0; count < 5; count += 1) {
      expect(await checkFormSubmissionLimit(from(), "register", 1, "a@example.test")).toBeNull();
    }
    expect(await checkFormSubmissionLimit(from(), "register", 1, "A@example.test")).toBeGreaterThan(60);
    expect(await checkFormSubmissionLimit(from(), "register", 1, "b@example.test")).toBeNull();
  });

  it("takes five an hour per client address, whatever the e-mail address", async () => {
    for (let count = 0; count < 5; count += 1) {
      expect(await checkFormSubmissionLimit(from("203.0.113.9"), "contact", 1, `${count}@example.test`)).toBeNull();
    }
    expect(await checkFormSubmissionLimit(from("203.0.113.9"), "contact", 1, "z@example.test")).toBeGreaterThan(0);
  });

  it("takes twenty registrations an hour from one address, and five contact messages", async () => {
    for (let count = 0; count < 20; count += 1) {
      expect(await checkFormSubmissionLimit(from("203.0.113.20"), "register", 1, `r${count}@example.test`)).toBeNull();
    }
    expect(await checkFormSubmissionLimit(from("203.0.113.20"), "register", 1, "r20@example.test")).toBeGreaterThan(0);
    for (let count = 0; count < 5; count += 1) {
      expect(await checkFormSubmissionLimit(from("203.0.113.21"), "contact", 1, `c${count}@example.test`)).toBeNull();
    }
    expect(await checkFormSubmissionLimit(from("203.0.113.21"), "contact", 1, "c5@example.test")).toBeGreaterThan(0);
  });
});
