import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const memory = vi.hoisted(() => ({ open: vi.fn(), resolve: vi.fn() }));
vi.mock("@/db/thread-notices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/thread-notices")>()),
  listOpenPhisNoticesOfTopic: memory.open,
}));
vi.mock("./raise", () => ({ raisePhiCoreNotice: vi.fn(), resolvePhiCoreNotice: memory.resolve }));
vi.mock("@/lib/db", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/db")>()), getPool: () => ({}) }));

import type { PhisStoredNotice } from "@/db/thread-notices";

import { PHIS_ADDON_EVENTS_STALL_MINUTES_DEFAULT } from "@phis/contracts/addon";

import { validatePhiConfig, type PhisConfig } from "@/lib/config-core";

import {
  judgePhiAddonEventsStalled,
  judgePhiBillingDunningFailed,
  judgePhiEmailProofsLimit,
  judgePhiMediaSiteLimit,
  judgePhiNotificationsUndeliverable,
  judgePhiSiteMemoryKilled,
  phiAddonNoticeKey,
  resolvePhiAddonEventsStallMinutes,
  settlePhiSiteMemoryKilledNotices,
} from "./core-conditions";

/** The judgements of Core's condition notices, without a database: when each raises, follows, keeps and resolves. */

const open = (siteId: number, key: string | null, params: Record<string, string> = {}) => ({ siteId, key, params }) as PhisStoredNotice;
const now = new Date("2026-12-15T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

describe("addon-events-stalled", () => {
  it("keys an Add-on by its id in the key pattern", () => {
    expect(phiAddonNoticeKey("@phis/shop")).toBe("phis:shop");
    expect(phiAddonNoticeKey("@acme/Shop~x")).toBe("acme:shop-x");
  });

  it("raises an enabled Add-on whose oldest owed event waits over its threshold, not one that waits less or is switched off", () => {
    const decisions = judgePhiAddonEventsStalled({
      backlog: [
        { siteId: 1, siteKey: "a", addonId: "@acme/late", waiting: 4, oldestAt: minutesAgo(31) },
        { siteId: 1, siteKey: "a", addonId: "@acme/young", waiting: 2, oldestAt: minutesAgo(10) },
        { siteId: 1, siteKey: "a", addonId: "@acme/off", waiting: 9, oldestAt: minutesAgo(600) },
      ],
      open: [],
      enabled: (addonId) => addonId !== "@acme/off",
      stallMinutes: () => 30,
      now,
      invalid: () => undefined,
    });
    expect(decisions).toEqual([{ siteId: 1, key: "acme:late", raise: { addon: "@acme/late", waiting: "4", minutes: "30" } }]);
  });

  it("judges each Site and Add-on by its own threshold", () => {
    const decisions = judgePhiAddonEventsStalled({
      backlog: [
        { siteId: 1, siteKey: "a", addonId: "@acme/slow", waiting: 1, oldestAt: minutesAgo(100) },
        { siteId: 2, siteKey: "b", addonId: "@acme/slow", waiting: 1, oldestAt: minutesAgo(100) },
        { siteId: 1, siteKey: "a", addonId: "@acme/eager", waiting: 1, oldestAt: minutesAgo(11) },
      ],
      open: [],
      enabled: () => true,
      stallMinutes: (entry) => (entry.addonId === "@acme/eager" ? 10 : entry.siteKey === "a" ? 120 : 60),
      now,
      invalid: () => undefined,
    });
    expect(decisions).toEqual([
      { siteId: 2, key: "acme:slow", raise: { addon: "@acme/slow", waiting: "1", minutes: "60" } },
      { siteId: 1, key: "acme:eager", raise: { addon: "@acme/eager", waiting: "1", minutes: "10" } },
    ]);
  });

  it("leaves a cell whose threshold cannot be read as it is, says so, and judges the others", () => {
    const invalid = vi.fn();
    const decisions = judgePhiAddonEventsStalled({
      backlog: [
        { siteId: 1, siteKey: "a", addonId: "@acme/broken", waiting: 3, oldestAt: minutesAgo(600) },
        { siteId: 2, siteKey: "b", addonId: "@acme/late", waiting: 1, oldestAt: minutesAgo(31) },
      ],
      // Open for the broken one: neither followed nor resolved while its threshold is wrong.
      open: [open(1, "acme:broken", { addon: "@acme/broken", waiting: "1" })],
      enabled: () => true,
      stallMinutes: (entry) => {
        if (entry.addonId === "@acme/broken") throw new Error("notices.addonEventsStallAfterMinutes.a[\"@acme/broken\"] must be a whole number");
        return 30;
      },
      now,
      invalid,
    });
    expect(decisions).toEqual([{ siteId: 2, key: "acme:late", raise: { addon: "@acme/late", waiting: "1", minutes: "30" } }]);
    expect(invalid).toHaveBeenCalledTimes(1);
    expect(invalid.mock.calls[0]![0]).toMatchObject({ siteId: 1, addonId: "@acme/broken" });
  });

  it("follows an open one while anything is owed, and resolves it once nothing is", () => {
    const decisions = judgePhiAddonEventsStalled({
      backlog: [{ siteId: 1, siteKey: "a", addonId: "@acme/late", waiting: 1, oldestAt: minutesAgo(1) }],
      open: [open(1, "acme:late", { addon: "@acme/late", waiting: "4" }), open(2, "acme:gone", { addon: "@acme/gone", waiting: "1" })],
      enabled: () => true,
      stallMinutes: () => 30,
      now,
      invalid: () => undefined,
    });
    expect(decisions).toEqual([
      { siteId: 1, key: "acme:late", raise: { addon: "@acme/late", waiting: "1", minutes: "30" } },
      { siteId: 2, key: "acme:gone", resolve: { addon: "@acme/gone" } },
    ]);
  });
});

describe("the stall threshold", () => {
  const manifest = (stallAfterMinutes?: number) => ({ eventDelivery: stallAfterMinutes === undefined ? undefined : { stallAfterMinutes } });
  const config = (minutes: unknown) => ({ notices: { addonEventsStallAfterMinutes: { a: { "@acme/slow": minutes } } } }) as unknown as PhisConfig;

  it("is the default, the manifest's, or the operator's for the Site and Add-on, which wins in both directions", () => {
    expect(resolvePhiAddonEventsStallMinutes({ config: {}, siteKey: "a", addonId: "@acme/slow", manifest: undefined })).toBe(PHIS_ADDON_EVENTS_STALL_MINUTES_DEFAULT);
    expect(resolvePhiAddonEventsStallMinutes({ config: {}, siteKey: "a", addonId: "@acme/slow", manifest: manifest(240) })).toBe(240);
    expect(resolvePhiAddonEventsStallMinutes({ config: config(10), siteKey: "a", addonId: "@acme/slow", manifest: manifest(240) })).toBe(10);
    expect(resolvePhiAddonEventsStallMinutes({ config: config(1440), siteKey: "a", addonId: "@acme/slow", manifest: manifest(10) })).toBe(1440);
    // Another Site, another Add-on: the manifest's.
    expect(resolvePhiAddonEventsStallMinutes({ config: config(10), siteKey: "b", addonId: "@acme/slow", manifest: manifest(240) })).toBe(240);
    expect(resolvePhiAddonEventsStallMinutes({ config: config(10), siteKey: "a", addonId: "@acme/other", manifest: undefined })).toBe(30);
  });

  it("refuses a setting out of bounds or of another type rather than reading the default", () => {
    for (const minutes of [5, 9, 1441, 30.5, "30", null]) {
      expect(() => resolvePhiAddonEventsStallMinutes({ config: config(minutes), siteKey: "a", addonId: "@acme/slow", manifest: undefined }))
        .toThrow(/addonEventsStallAfterMinutes/u);
      expect(validatePhiConfig(config(minutes)).some((issue) => issue.startsWith("notices.addonEventsStallAfterMinutes"))).toBe(true);
    }
    expect(validatePhiConfig({ notices: { addonEventsStallAfterMinutes: { a: { "not-an-id": 30 } } } }).length).toBe(1);
    expect(validatePhiConfig({ notices: { addonEventsStallAfterMinutes: [] } } as unknown as PhisConfig).length).toBe(1);
    expect(validatePhiConfig(config(10))).toEqual([]);
  });

  it("reads only the path to its own cell: a bad value of another Site or Add-on is that cell's", () => {
    const mixed = { notices: { addonEventsStallAfterMinutes: { a: { "@acme/slow": 3, "@acme/fine": 60 }, b: [] } } } as unknown as PhisConfig;
    expect(resolvePhiAddonEventsStallMinutes({ config: mixed, siteKey: "a", addonId: "@acme/fine", manifest: undefined })).toBe(60);
    expect(resolvePhiAddonEventsStallMinutes({ config: mixed, siteKey: "c", addonId: "@acme/slow", manifest: undefined })).toBe(30);
    expect(() => resolvePhiAddonEventsStallMinutes({ config: mixed, siteKey: "a", addonId: "@acme/slow", manifest: undefined })).toThrow(/10 to 1440/u);
    expect(() => resolvePhiAddonEventsStallMinutes({ config: mixed, siteKey: "b", addonId: "@acme/slow", manifest: undefined })).toThrow(/\.b must be an object/u);
    // An inherited name is no setting.
    expect(resolvePhiAddonEventsStallMinutes({ config: mixed, siteKey: "constructor", addonId: "@acme/slow", manifest: undefined })).toBe(30);
  });

  it("refuses a manifest value out of bounds rather than reading the default", () => {
    expect(() => resolvePhiAddonEventsStallMinutes({ config: {}, siteKey: "a", addonId: "@acme/slow", manifest: manifest(2) })).toThrow(/stallAfterMinutes/u);
  });
});

describe("notifications-undeliverable", () => {
  it("opens at three mails given up in a day, follows down to one and resolves at none", () => {
    const failed = new Map([[1, 2], [2, 3], [3, 1]]);
    expect(judgePhiNotificationsUndeliverable({ failed, open: [] })).toEqual([{ siteId: 2, key: null, raise: { failed: "3" } }]);
    expect(judgePhiNotificationsUndeliverable({ failed, open: [open(3, null, { failed: "5" }), open(4, null, { failed: "3" })] })).toEqual([
      { siteId: 3, key: null, raise: { failed: "1" } },
      { siteId: 4, key: null, resolve: {} },
      { siteId: 2, key: null, raise: { failed: "3" } },
    ]);
  });
});

describe("billing-dunning-failed", () => {
  it("raises a Site the run could not remind on, and resolves only a Site the run looked at whole", () => {
    const failed = new Map([[1, 2]]);
    const notices = [open(1, null, { failed: "1" }), open(2, null, { failed: "4" }), open(3, null, { failed: "1" })];
    expect(judgePhiBillingDunningFailed({ failed, open: notices, sawSite: () => true })).toEqual([
      { siteId: 1, key: null, raise: { failed: "2" } },
      { siteId: 2, key: null, resolve: {} },
      { siteId: 3, key: null, resolve: {} },
    ]);
    // Stopped within Site 3: Site 2, walked past, is settled now; Site 3 waits for a run that sees it whole.
    expect(judgePhiBillingDunningFailed({ failed, open: notices, sawSite: (siteId) => siteId < 3 })).toEqual([
      { siteId: 1, key: null, raise: { failed: "2" } },
      { siteId: 2, key: null, resolve: {} },
    ]);
    expect(judgePhiBillingDunningFailed({ failed, open: notices, sawSite: () => false })).toEqual([{ siteId: 1, key: null, raise: { failed: "2" } }]);
  });
});

describe("media-site-limit-near", () => {
  const open = (siteId: number) => ({ siteId, key: null }) as PhisStoredNotice;
  const judge = (usedBytes: number, isOpen: boolean, quotaBytes = 100) =>
    judgePhiMediaSiteLimit({ sites: [{ siteId: 1, quotaBytes, usedBytes }], open: isOpen ? [open(1)] : [] });
  const raised = (percent: string) => [{ siteId: 1, key: null, raise: { percent, limit: "100 B" } }];

  it("raises at 90 %, not at 89", () => {
    expect(judge(89, false)).toEqual([]);
    expect(judge(90, false)).toEqual(raised("90"));
  });

  it("follows an open notice down to 85 % and resolves below", () => {
    expect(judge(85, true)).toEqual(raised("85"));
    expect(judge(84, true)).toEqual([{ siteId: 1, key: null, resolve: {} }]);
  });

  it("counts a limit of 0 as full and resolves where the limit is lifted", () => {
    expect(judge(0, false, 0)).toEqual([{ siteId: 1, key: null, raise: { percent: "100", limit: "0 B" } }]);
    expect(judgePhiMediaSiteLimit({ sites: [], open: [open(2)] })).toEqual([{ siteId: 2, key: null, resolve: {} }]);
  });
});

describe("email-proofs-limit-near", () => {
  const open = (siteId: number) => ({ siteId, key: null }) as PhisStoredNotice;
  const judge = (sent: number, isOpen: boolean, limit = 500) =>
    judgePhiEmailProofsLimit({ sites: [{ siteId: 1, sent, limit }], open: isOpen ? [open(1)] : [] });
  const raised = (sent: string, limit = "500") => [{ siteId: 1, key: null, raise: { sent, limit } }];

  it("raises at 80 % and tells the number rounded down to a tenth of the limit", () => {
    expect(judge(399, false)).toEqual([]);
    expect(judge(400, false)).toEqual(raised("400"));
    expect(judge(449, false)).toEqual(raised("400"));
    expect(judge(5, false, 5)).toEqual(raised("5", "5"));
  });

  it("follows an open notice down to 60 % and resolves below", () => {
    expect(judge(300, true)).toEqual(raised("300"));
    expect(judge(299, true)).toEqual([{ siteId: 1, key: null, resolve: {} }]);
  });

  it("tells nothing of a limit of 0 and resolves where nothing was sent", () => {
    expect(judge(3, false, 0)).toEqual([]);
    expect(judge(3, true, 0)).toEqual([{ siteId: 1, key: null, resolve: {} }]);
    expect(judgePhiEmailProofsLimit({ sites: [], open: [open(2)] })).toEqual([{ siteId: 2, key: null, resolve: {} }]);
  });
});

describe("site-memory-killed", () => {
  const raised = (siteId: number, key: string, minutes: number) =>
    ({ siteId, key, params: {}, lastRaisedAt: minutesAgo(minutes).toISOString() }) as unknown as PhisStoredNotice;

  it("resolves a notice 24 hours after its last raise, not before", () => {
    expect(judgePhiSiteMemoryKilled({
      open: [raised(1, "instance", 24 * 60), raised(1, "build", 24 * 60 - 1), raised(2, "instance", 3000)], now,
    })).toEqual([{ siteId: 1, key: "instance", resolve: {} }, { siteId: 2, key: "instance", resolve: {} }]);
  });

  it("is settled from the open notices of its topic", async () => {
    memory.open.mockResolvedValue([raised(1, "instance", 25 * 60), raised(1, "build", 5)]);
    expect(await settlePhiSiteMemoryKilledNotices(now)).toEqual({ raised: 0, resolved: 1 });
    expect(memory.open).toHaveBeenCalledWith({}, "@phis/server/core", "site-memory-killed");
    expect(memory.resolve.mock.calls).toEqual([[{ siteId: 1, topic: "site-memory-killed", key: "instance", params: {} }]]);
  });
});
