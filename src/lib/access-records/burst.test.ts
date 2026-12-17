import { describe, expect, it } from "vitest";

import { createPhisAccessBurstTracker } from "./burst.ts";
import { decodePhisAccessCursor, encodePhisAccessCursor } from "./cursor.ts";

const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);

describe("the burst tracker", () => {
  it("marks from the record that passes the per-minute threshold and logs once", () => {
    const tracker = createPhisAccessBurstTracker();
    const verdicts = Array.from({ length: 6 }, () => tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, now: T0 }));
    expect(verdicts.map((verdict) => verdict.burst)).toEqual([false, false, false, true, true, true]);
    expect(verdicts.filter((verdict) => verdict.log)).toEqual([{ burst: true, log: { window: "1m", count: 4 } }]);
  });

  it("counts per Site, kind and key", () => {
    const tracker = createPhisAccessBurstTracker();
    for (let i = 0; i < 3; i += 1) tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, now: T0 });
    expect(tracker.note({ siteId: 2, kind: "address", key: "a", perMinute: 3, now: T0 }).burst).toBe(false);
    expect(tracker.note({ siteId: 1, kind: "prefix", key: "a", perMinute: 3, now: T0 }).burst).toBe(false);
    expect(tracker.note({ siteId: 1, kind: "address", key: "b", perMinute: 3, now: T0 }).burst).toBe(false);
  });

  it("slides: a quiet minute resets the short window, ten minutes of steady traffic trips the long one", () => {
    const tracker = createPhisAccessBurstTracker();
    for (let i = 0; i < 3; i += 1) tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, now: T0 });
    expect(tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, now: T0 + 61_000 }).burst).toBe(false);
    // Three a minute never exceeds 3 per minute, but passes 15 in ten minutes.
    const steady = createPhisAccessBurstTracker();
    let burst = false;
    for (let minute = 0; minute < 10; minute += 1) {
      for (let i = 0; i < 3; i += 1) burst ||= steady.note({ siteId: 1, kind: "address", key: "s", perMinute: 3, now: T0 + minute * 60_000 }).burst;
    }
    expect(burst).toBe(true);
    // Forgotten when idle for ten minutes.
    expect(tracker.note({ siteId: 1, kind: "address", key: "a", perMinute: 3, now: T0 + 20 * 60_000 }).burst).toBe(false);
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
