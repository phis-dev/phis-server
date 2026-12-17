/**
 * Unusual frequency at ingest (`PhisAccessRecordFlag.Burst`).
 *
 * Core sees the whole address of a record for as long as it normalizes it, and counts there: requests per
 * address and per network prefix, over a sliding minute and a sliding ten minutes, per Site. A record that
 * leaves a count above the Site's threshold is marked; the caller logs `access.burst` once per key per
 * window length and ten minutes, with the prefix and never the address. The counters live in this process
 * only -- an instance sees the batches it was sent -- are bounded, and are forgotten when idle. Blocking is
 * not this pipeline's job: batches arrive seconds late, and real-time defence stays at the web server.
 */

const MINUTE_MS = 60_000;
const WINDOW_MINUTES = 10;
/** The ten-minute threshold is this many times the per-minute one. */
export const PHIS_ACCESS_BURST_LONG_FACTOR = 5;
/** Counters kept per kind; past it the idlest are dropped. */
const MAX_KEYS = 50_000;
const LOG_COOLDOWN_MS = WINDOW_MINUTES * MINUTE_MS;

type Counter = {
  /** Minute number of the first bucket. */
  head: number;
  /** One count per minute, `buckets[0]` the minute `head`, oldest last. */
  buckets: number[];
  lastLoggedAt: number;
};

export type PhisAccessBurstVerdict = {
  burst: boolean;
  /** Set where this record is the one that crossed a threshold and the key is not in its log cooldown. */
  log: { window: "1m" | "10m"; count: number } | null;
};

export type PhisAccessBurstTracker = {
  /** Counts one record and answers whether the key is above a threshold. */
  note(input: { siteId: number; kind: "address" | "prefix"; key: string; perMinute: number; now: number }): PhisAccessBurstVerdict;
  size(): number;
};

export function createPhisAccessBurstTracker(): PhisAccessBurstTracker {
  const counters = new Map<string, Counter>();
  let swept = 0;

  const sweep = (now: number) => {
    if (now - swept < MINUTE_MS && counters.size <= MAX_KEYS) return;
    swept = now;
    const minute = Math.floor(now / MINUTE_MS);
    for (const [key, counter] of counters) {
      if (minute - counter.head >= WINDOW_MINUTES) counters.delete(key);
    }
    // Still over the bound: a flood of distinct keys. Forget the oldest insertions first.
    for (const key of counters.keys()) {
      if (counters.size <= MAX_KEYS) break;
      counters.delete(key);
    }
  };

  return {
    note({ siteId, kind, key, perMinute, now }) {
      sweep(now);
      const minute = Math.floor(now / MINUTE_MS);
      const mapKey = `${siteId}|${kind}|${key}`;
      let counter = counters.get(mapKey);
      if (!counter) {
        counter = { head: minute, buckets: [0], lastLoggedAt: 0 };
        counters.set(mapKey, counter);
      }
      // Shift to the current minute: new empty buckets in front, anything past ten minutes cut off.
      const shift = minute - counter.head;
      if (shift > 0) {
        counter.buckets = [...new Array<number>(Math.min(shift, WINDOW_MINUTES)).fill(0), ...counter.buckets].slice(0, WINDOW_MINUTES);
        counter.head = minute;
      }
      counter.buckets[0] = (counter.buckets[0] ?? 0) + 1;
      const inMinute = counter.buckets[0]!;
      const inTenMinutes = counter.buckets.reduce((sum, count) => sum + count, 0);
      const over: { window: "1m" | "10m"; count: number } | null =
        inMinute > perMinute
          ? { window: "1m", count: inMinute }
          : inTenMinutes > perMinute * PHIS_ACCESS_BURST_LONG_FACTOR
            ? { window: "10m", count: inTenMinutes }
            : null;
      if (!over) return { burst: false, log: null };
      if (now - counter.lastLoggedAt < LOG_COOLDOWN_MS) return { burst: true, log: null };
      counter.lastLoggedAt = now;
      return { burst: true, log: over };
    },
    size: () => counters.size,
  };
}

const TRACKER_KEY = Symbol.for("phis.access-records.burst-tracker");

/** The process's one tracker. */
export function getPhisAccessBurstTracker(): PhisAccessBurstTracker {
  const holder = globalThis as typeof globalThis & { [TRACKER_KEY]?: PhisAccessBurstTracker };
  holder[TRACKER_KEY] ??= createPhisAccessBurstTracker();
  return holder[TRACKER_KEY];
}
