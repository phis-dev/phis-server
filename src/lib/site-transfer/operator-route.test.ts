import { describe, expect, it, vi } from "vitest";

import { answerPhisOperatorError, PhisOperatorRequestError, PHIS_TRANSFER_FAULT_TEXT } from "./operator-route";

vi.mock("server-only", () => ({}));
const logged = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/log", () => ({
  logRuntimeEvent: (_level: string, _event: string, data: { message: string }) => { logged.push(data.message); },
  normalizeLogThrowable: () => ({}),
}));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));

describe("a fault in an operator or member call", () => {
  const fault = new Error('duplicate key value violates unique constraint "site_pages_pkey"');

  it("keeps its detail from a member and logs it", async () => {
    const answer = answerPhisOperatorError("site.import.failed", "alpha", fault, "member");
    expect(answer.status).toBe(500);
    expect(await answer.json()).toEqual({ error: PHIS_TRANSFER_FAULT_TEXT });
    expect(logged).toContain(fault.message);
  });

  it("answers it to the operator", async () => {
    expect(await answerPhisOperatorError("site.import.failed", "alpha", fault).json()).toEqual({ error: fault.message });
  });

  it("still tells a member what is wrong with their request", async () => {
    const answer = answerPhisOperatorError("x", "alpha", new PhisOperatorRequestError("parts must be a list."), "member");
    expect(await answer.json()).toEqual({ error: "parts must be a list." });
  });
});
