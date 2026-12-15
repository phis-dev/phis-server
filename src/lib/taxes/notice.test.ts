import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({ waiting: vi.fn(), raise: vi.fn(), resolve: vi.fn(), sync: vi.fn(), log: vi.fn() }));

vi.mock("../../db/taxes.mts", () => ({ countPhisTaxRateChangesProposed: mocks.waiting }));
vi.mock("../notices/raise.ts", () => ({ raisePhiCoreNotice: mocks.raise, resolvePhiCoreNotice: mocks.resolve }));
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
  it("is raised with the number waiting by a run that proposed changes, left by one that proposed none, resolved once nothing waits", async () => {
    expect(await noticePhisTaxRatesProposed(7, result(2))).toBe(2);
    expect(mocks.raise).toHaveBeenCalledWith({ siteId: 7, topic: "tax-rates-proposed", params: { waiting: "2" } });
    expect(await noticePhisTaxRatesProposed(7, result(0))).toBe(2);
    expect(mocks.raise).toHaveBeenCalledTimes(1);
    expect(mocks.resolve).not.toHaveBeenCalled();
    mocks.waiting.mockResolvedValue(0);
    expect(await noticePhisTaxRatesProposed(7, result(0))).toBe(0);
    expect(mocks.resolve).toHaveBeenCalledWith({ siteId: 7, topic: "tax-rates-proposed" });
  });

  it("is settled after a decision only once nothing waits, and a failure leaves the decision standing", async () => {
    await settlePhisTaxRatesNotice({ id: 7, key: "shop" });
    expect(mocks.resolve).not.toHaveBeenCalled();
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
