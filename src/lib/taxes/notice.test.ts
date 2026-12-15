import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({ waiting: vi.fn(), raise: vi.fn(), resolve: vi.fn(), sync: vi.fn(), log: vi.fn(), locked: { query: () => {} } }));

vi.mock("../../db/taxes.mts", () => ({ countPhisTaxRateChangesProposed: mocks.waiting }));
/*
 * The notice is written by `settlePhiCoreNotice`, which hands `decide` the transaction holding the sender's
 * lock. The double runs `decide` on a stand-in connection and records what it decided.
 */
vi.mock("../notices/raise.ts", () => ({
  settlePhiCoreNotice: async (input: { siteId: number; topic: string; decide: (db: unknown) => Promise<unknown> }) => {
    const decision = await input.decide(mocks.locked) as { raise: Record<string, string> } | { resolve: Record<string, string> } | null;
    if (decision === null) return null;
    return "raise" in decision
      ? mocks.raise({ siteId: input.siteId, topic: input.topic, params: decision.raise })
      : mocks.resolve({ siteId: input.siteId, topic: input.topic });
  },
}));
vi.mock("./rate-sync.ts", () => ({ syncPhisTaxRates: mocks.sync }));
vi.mock("../log", () => ({ logRuntimeEvent: mocks.log, normalizeLogThrowable: (error: unknown) => error }));
vi.mock("../db", () => ({ getPool: () => ({}) }));

import { noticePhisTaxRatesProposed, settlePhisTaxRatesNotice } from "./notice.ts";
import { runPhisTaxRateSync } from "./runtime.ts";

const result = (proposed: number) => ({ date: "2026-12-06", sources: [], checked: 0, proposed, pending: 0, silent: 0, blocked: 0, unasked: 0 });
const SITE = { siteId: 7, siteKey: "shop", timeZone: "Europe/Zurich" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.waiting.mockResolvedValue(2);
  mocks.raise.mockResolvedValue({});
  mocks.resolve.mockResolvedValue(null);
});

describe("the notice of a source's proposals", () => {
  it("is raised with the number waiting by every run while changes wait, resolved once nothing waits, counted under the lock", async () => {
    expect(await noticePhisTaxRatesProposed(7)).toBe(2);
    expect(mocks.raise).toHaveBeenCalledWith({ siteId: 7, topic: "tax-rates-proposed", params: { waiting: "2" } });
    // Counted on the transaction that holds the sender's lock, not before it.
    expect(mocks.waiting).toHaveBeenCalledWith(mocks.locked, 7);
    // A run that proposed nothing new while changes still wait raises again: a repeat, or a reopening of a
    // notice a decision resolved at the same moment (M3).
    expect(await noticePhisTaxRatesProposed(7)).toBe(2);
    expect(mocks.raise).toHaveBeenCalledTimes(2);
    expect(mocks.resolve).not.toHaveBeenCalled();
    mocks.waiting.mockResolvedValue(0);
    expect(await noticePhisTaxRatesProposed(7)).toBe(0);
    expect(mocks.resolve).toHaveBeenCalledWith({ siteId: 7, topic: "tax-rates-proposed" });
  });

  it("is settled after a decision only once nothing waits, and a failure leaves the decision standing", async () => {
    await settlePhisTaxRatesNotice({ id: 7, key: "shop" });
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.raise).not.toHaveBeenCalled();
    expect(mocks.waiting).toHaveBeenCalledWith(mocks.locked, 7);
    mocks.waiting.mockResolvedValue(0);
    await settlePhisTaxRatesNotice({ id: 7, key: "shop" });
    expect(mocks.resolve).toHaveBeenCalledWith({ siteId: 7, topic: "tax-rates-proposed" });
    mocks.resolve.mockRejectedValueOnce(new Error("database gone"));
    await settlePhisTaxRatesNotice({ id: 7, key: "shop" });
    expect(mocks.log).toHaveBeenCalledWith("error", "tax.rates.notice_failed", expect.objectContaining({ siteKey: "shop" }));
  });

  it("is looked at by every run of the sources, and a failed notice leaves the run standing", async () => {
    mocks.sync.mockResolvedValueOnce(result(3));
    expect((await runPhisTaxRateSync(SITE, new AbortController().signal)).proposed).toBe(3);
    expect(mocks.raise).toHaveBeenCalledTimes(1);

    mocks.sync.mockResolvedValueOnce(result(1));
    mocks.waiting.mockRejectedValueOnce(new Error("database gone"));
    expect((await runPhisTaxRateSync(SITE, new AbortController().signal)).proposed).toBe(1);
    expect(mocks.log).toHaveBeenCalledWith("error", "tax.rates.notice_failed", expect.objectContaining({ siteKey: "shop" }));
  });
});
