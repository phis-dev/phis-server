import { describe, expect, it } from "vitest";

import { createPhisAccessBurstTracker } from "./burst.ts";
import { decodePhisAccessCursor, encodePhisAccessCursor } from "./cursor.ts";

const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);

describe("the burst tracker", () => {
  it("marks from the record that passes the per-minute threshold and logs once", () => {
    const tracker = createPhisAccessBurstTracker();
    const verdicts = Array.from({ length: 6 }, () => tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, at: T0, now: T0 }));
    expect(verdicts.map((verdict) => verdict.burst)).toEqual([false, false, false, true, true, true]);
    expect(verdicts.filter((verdict) => verdict.log)).toEqual([{ burst: true, log: { window: "1m", count: 4 } }]);
  });

  it("counts per Site, kind and key", () => {
    const tracker = createPhisAccessBurstTracker();
    for (let i = 0; i < 3; i += 1) tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, at: T0, now: T0 });
    expect(tracker.note({ siteId: 2, kind: "address", key: "a", perMinute: 3, at: T0, now: T0 }).burst).toBe(false);
    expect(tracker.note({ siteId: 1, kind: "prefix", key: "a", perMinute: 3, at: T0, now: T0 }).burst).toBe(false);
    expect(tracker.note({ siteId: 1, kind: "address", key: "b", perMinute: 3, at: T0, now: T0 }).burst).toBe(false);
  });

  it("slides: a quiet minute resets the short window, ten minutes of steady traffic trips the long one", () => {
    const tracker = createPhisAccessBurstTracker();
    for (let i = 0; i < 3; i += 1) tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, at: T0, now: T0 });
    expect(tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, at: T0 + 61_000, now: T0 + 61_000 }).burst).toBe(false);
    // Three a minute never exceeds 3 per minute, but passes 15 in ten minutes.
    const steady = createPhisAccessBurstTracker();
    let burst = false;
    for (let minute = 0; minute < 10; minute += 1) {
      for (let i = 0; i < 3; i += 1) burst ||= steady.note({ siteId: 1, kind: "address", key: "s", perMinute: 3, at: T0 + minute * 60_000, now: T0 + minute * 60_000 }).burst;
    }
    expect(burst).toBe(true);
    // Forgotten when idle for ten minutes.
    expect(tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, at: T0 + 20 * 60_000, now: T0 + 20 * 60_000 }).burst).toBe(false);
  });
});

describe("the burst tracker's time and bounds", () => {
  const MINUTE = 60_000;

  it("counts a record in the minute it was made, not the one its batch arrived in", () => {
    const tracker = createPhisAccessBurstTracker();
    const now = T0 + 5 * MINUTE;
    // Two requests in each of three past minutes, all arriving in one late batch: never more than 2 a minute.
    const verdicts = [0, 1, 2].flatMap((minute) =>
      [0, 1].map(() => tracker.note({ siteId: 1, kind: "address", key: "late", perMinute: 3, at: T0 + minute * MINUTE, now })));
    expect(verdicts.some((verdict) => verdict.burst)).toBe(false);
    // Four in the same past minute is a burst, though they arrive in the current one.
    const fast = createPhisAccessBurstTracker();
    const burst = Array.from({ length: 4 }, () => fast.note({ siteId: 1, kind: "address", key: "x", perMinute: 3, at: T0, now }));
    expect(burst.map((verdict) => verdict.burst)).toEqual([false, false, false, true]);
  });

  it("takes records out of order, and ignores one older than the ten minutes it keeps", () => {
    const tracker = createPhisAccessBurstTracker();
    const now = T0 + 12 * MINUTE;
    tracker.note({ siteId: 1, kind: "address", key: "k", perMinute: 3, at: T0 + 11 * MINUTE, now });
    // Inside the ten minutes behind the newest: counted in its own minute.
    expect(tracker.note({ siteId: 1, kind: "address", key: "k", perMinute: 1, at: T0 + 5 * MINUTE, now }).burst).toBe(false);
    expect(tracker.note({ siteId: 1, kind: "address", key: "k", perMinute: 1, at: T0 + 5 * MINUTE, now }).burst).toBe(true);
    // Eleven minutes behind: not counted, no verdict.
    expect(tracker.note({ siteId: 1, kind: "address", key: "k", perMinute: 1, at: T0, now })).toEqual({ burst: false, log: null });
  });

  it("drops the idlest down to 90 percent in one go once past the bound, and keeps the one in use", () => {
    const tracker = createPhisAccessBurstTracker(100);
    for (let key = 0; key < 100; key += 1) tracker.note({ siteId: 1, kind: "address", key: `k${key}`, perMinute: 3, at: T0, now: T0 });
    expect(tracker.size()).toBe(100);
    // k0 is used again, so it is no longer the idlest.
    tracker.note({ siteId: 1, kind: "address", key: "k0", perMinute: 3, at: T0, now: T0 });
    tracker.note({ siteId: 1, kind: "address", key: "new", perMinute: 3, at: T0, now: T0 });
    expect(tracker.size()).toBe(90);
    // k1 went; k0 stayed with its two counts, so two more pass 3 on its fourth.
    expect(tracker.note({ siteId: 1, kind: "address", key: "k0", perMinute: 3, at: T0, now: T0 }).burst).toBe(false);
    expect(tracker.note({ siteId: 1, kind: "address", key: "k0", perMinute: 3, at: T0, now: T0 }).burst).toBe(true);
    // The next new key finds room: no sweep, no further eviction until the bound is reached again.
    for (let key = 0; key < 10; key += 1) tracker.note({ siteId: 1, kind: "address", key: `n${key}`, perMinute: 3, at: T0, now: T0 });
    expect(tracker.size()).toBe(100);
  });
});

describe("the cursor", () => {
  it("round-trips and refuses what it did not write", () => {
    const cursor = encodePhisAccessCursor("12345678901", "42");
    expect(decodePhisAccessCursor(cursor)).toEqual({ tx: "12345678901", id: "42" });
    expect(decodePhisAccessCursor("###")).toBeNull();
    expect(decodePhisAccessCursor(Buffer.from("a:b").toString("base64url"))).toBeNull();
  });
});
