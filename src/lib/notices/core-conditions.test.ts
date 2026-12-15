import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { PhisStoredNotice } from "@/db/thread-notices";

import {
  judgePhiAddonEventsStalled,
  judgePhiBillingDunningFailed,
  judgePhiNotificationsUndeliverable,
  phiAddonNoticeKey,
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

  it("raises an enabled Add-on whose oldest owed event waits over 30 minutes, not one that waits less or is switched off", () => {
    const decisions = judgePhiAddonEventsStalled({
      backlog: [
        { siteId: 1, addonId: "@acme/late", waiting: 4, oldestAt: minutesAgo(31) },
        { siteId: 1, addonId: "@acme/young", waiting: 2, oldestAt: minutesAgo(10) },
        { siteId: 1, addonId: "@acme/off", waiting: 9, oldestAt: minutesAgo(600) },
      ],
      open: [],
      enabled: (addonId) => addonId !== "@acme/off",
      now,
    });
    expect(decisions).toEqual([{ siteId: 1, key: "acme:late", raise: { addon: "@acme/late", waiting: "4" } }]);
  });

  it("follows an open one while anything is owed, and resolves it once nothing is", () => {
    const decisions = judgePhiAddonEventsStalled({
      backlog: [{ siteId: 1, addonId: "@acme/late", waiting: 1, oldestAt: minutesAgo(1) }],
      open: [open(1, "acme:late", { addon: "@acme/late", waiting: "4" }), open(2, "acme:gone", { addon: "@acme/gone", waiting: "1" })],
      enabled: () => true,
      now,
    });
    expect(decisions).toEqual([
      { siteId: 1, key: "acme:late", raise: { addon: "@acme/late", waiting: "1" } },
      { siteId: 2, key: "acme:gone", resolve: { addon: "@acme/gone" } },
    ]);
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
  it("raises a Site the run could not remind on, and resolves only after a whole run", () => {
    const failed = new Map([[1, 2]]);
    const notices = [open(1, null, { failed: "1" }), open(2, null, { failed: "4" })];
    expect(judgePhiBillingDunningFailed({ failed, open: notices, complete: true })).toEqual([
      { siteId: 1, key: null, raise: { failed: "2" } },
      { siteId: 2, key: null, resolve: {} },
    ]);
    expect(judgePhiBillingDunningFailed({ failed, open: notices, complete: false })).toEqual([{ siteId: 1, key: null, raise: { failed: "2" } }]);
  });
});
