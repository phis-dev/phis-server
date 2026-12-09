import { beforeEach, describe, expect, it, vi } from "vitest";
import { PhiBaseRole } from "@phis/contracts/access";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({ holders: vi.fn(), notify: vi.fn(), sync: vi.fn(), log: vi.fn() }));

vi.mock("../../db/user-site-memberships.ts", () => ({ listPhiSiteUserIdsWithCoreRolesOrLadderLevel: mocks.holders }));
vi.mock("../notifications/enqueue.ts", () => ({ notifyPhiPerson: mocks.notify }));
vi.mock("./rate-sync.ts", () => ({ syncPhisTaxRates: mocks.sync }));
vi.mock("../log", () => ({ logRuntimeEvent: mocks.log, normalizeLogThrowable: (error: unknown) => error }));
vi.mock("../db", () => ({ getPool: () => ({}) }));

import { noticePhisTaxRatesProposed } from "./notice.ts";
import { PHI_CORE_ACCOUNTING_LADDER } from "../authorization.ts";
import { runPhisTaxRateSync } from "./runtime.ts";

const result = (proposed: number) => ({ date: "2026-12-06", sources: [], checked: 0, proposed, pending: 0, silent: 0, blocked: 0, unasked: 0 });
const SITE = { siteId: 7, siteKey: "shop", timeZone: "Europe/Zurich" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.holders.mockResolvedValue([3, 9]);
  mocks.notify.mockResolvedValue("n1");
});

describe("the notice of a source's proposals", () => {
  it("writes once to each Admin and Manager of Core's accounting ladder, through the drain, and to nobody for a run without proposals", async () => {
    expect(await noticePhisTaxRatesProposed(7, result(0))).toBe(0);
    expect(mocks.holders).not.toHaveBeenCalled();
    expect(await noticePhisTaxRatesProposed(7, result(2))).toBe(2);
    expect(mocks.holders).toHaveBeenCalledWith(7, { roleFlags: PhiBaseRole.Admin, ladder: PHI_CORE_ACCOUNTING_LADDER, minLevel: 15 });
    expect(mocks.notify.mock.calls.map(([input]) => input)).toEqual([3, 9].map(userId => ({
      siteId: 7, occasion: "tax_rates_proposed", recipient: { userId }, params: { proposed: 2, date: "2026-12-06" }, immediate: false })));
  });

  it("is written by a run of the sources that proposed changes, once, and a failed notice leaves the run standing", async () => {
    mocks.sync.mockResolvedValueOnce(result(0));
    await runPhisTaxRateSync(SITE, new AbortController().signal);
    expect(mocks.notify).not.toHaveBeenCalled();

    mocks.sync.mockResolvedValueOnce(result(3));
    expect((await runPhisTaxRateSync(SITE, new AbortController().signal)).proposed).toBe(3);
    expect(mocks.notify).toHaveBeenCalledTimes(2);

    mocks.sync.mockResolvedValueOnce(result(1));
    mocks.holders.mockRejectedValueOnce(new Error("database gone"));
    expect((await runPhisTaxRateSync(SITE, new AbortController().signal)).proposed).toBe(1);
    expect(mocks.log).toHaveBeenCalledWith("error", "tax.rates.notice_failed", expect.objectContaining({ siteKey: "shop" }));
  });
});
