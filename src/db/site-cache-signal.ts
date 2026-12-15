import "server-only";

import { getPool } from "@/lib/db";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";

/*
 * How every instance of Core learns that a Site's row changed (0.15 A9/B5): `phis site set`, the Admin's
 * settings, an import -- or a hand-written UPDATE -- in another process.
 *
 * The signal is `phis.site_read_marker`, which the database moves itself: a statement-level trigger on
 * `phis.sites` advances a Site's marker on any update of its row (DB.md), and publishes move it too. Each
 * instance compares the markers with the ones it saw last, at most once per `PHIS_SITE_CACHE_CHECK_MS`
 * and only when a cached Site read is asked for, and drops the cached rows of every Site whose marker
 * moved (and every Site it no longer finds). So a change is seen by all instances within two seconds;
 * the cost is one indexed read of a table with one row per Site, every two seconds while there is
 * traffic, and none on an idle instance. A request does not wait for the read unless the check is due.
 *
 * Not LISTEN/NOTIFY: that needs a connection held open per instance outside the pool, loses what was
 * sent while it reconnects, does not pass a transaction-pooling proxy, and would have to be sent by every
 * writer -- the trigger already is the one place every writer passes. A Site process reads the same
 * marker through `GET /api/v1/site` for its own caches.
 */

export const PHIS_SITE_CACHE_CHECK_MS = 2_000;

type Invalidator = (siteIds: readonly number[]) => void;

const invalidators: Invalidator[] = [];
let seen: Map<number, string> | null = null;
let checkedAt = 0;
let pending: Promise<void> | null = null;

/*
 * Which invalidation each Site saw last, counted by one generation for the process. A cache fills a miss
 * from a read that may still be under way when the Site is invalidated -- by the marker look of a
 * concurrent request, or by a writer in this process -- and storing that read afterwards would keep the
 * row as it was before the change until the Site's next change. So a read notes the generation before it
 * starts, and its row is stored only if no invalidation of that Site came since. One entry per Site.
 */
let generation = 0;
let everySiteInvalidatedAt = 0;
const siteInvalidatedAt = new Map<number, number>();

/** A cache of Site rows registers how to drop the rows of some Sites. */
export function registerPhisSiteCacheInvalidator(invalidator: Invalidator) {
  invalidators.push(invalidator);
}

/**
 * Counts an invalidation of these Sites, or of every Site where none are named: a cache read that started
 * before it is not stored (`isPhisSiteCacheReadCurrent`). The marker look counts its own; a writer in
 * this process that drops cached rows itself counts it here.
 */
export function notePhisSiteCacheInvalidation(siteIds?: readonly number[]) {
  generation += 1;
  if (!siteIds) {
    everySiteInvalidatedAt = generation;
    return;
  }
  for (const siteId of siteIds) siteInvalidatedAt.set(siteId, generation);
}

/** The generation a cache read notes before it starts, after `refreshPhisSiteCachesIfStale`. */
export function readPhisSiteCacheGeneration() {
  return generation;
}

/**
 * Whether a read that started at `startedAt` may be stored for this Site: false once the Site -- or every
 * Site -- was invalidated after it started.
 */
export function isPhisSiteCacheReadCurrent(siteId: number, startedAt: number) {
  return Math.max(everySiteInvalidatedAt, siteInvalidatedAt.get(siteId) ?? 0) <= startedAt;
}

function invalidate(siteIds: readonly number[]) {
  notePhisSiteCacheInvalidation(siteIds);
  for (const invalidator of invalidators) invalidator(siteIds);
}

async function check() {
  const { rows } = await getPool().query<{ site_id: number; marker: string }>(
    "SELECT site_id, marker::text AS marker FROM phis.site_read_marker",
  );
  const next = new Map(rows.map((row) => [row.site_id, row.marker]));
  if (seen) {
    const changed = [...new Set([...seen.keys(), ...next.keys()])].filter((siteId) => seen!.get(siteId) !== next.get(siteId));
    if (changed.length > 0) invalidate(changed);
  } else {
    // The first look has nothing to compare with: whatever was cached before it is dropped.
    notePhisSiteCacheInvalidation();
    invalidate([...next.keys()]);
  }
  seen = next;
}

/**
 * Drops the cached rows of Sites that changed since the last look, if a look is due. Concurrent callers
 * share one read; a failed read is logged and retried at the next due time, and the caches stay as they
 * were meanwhile.
 */
export async function refreshPhisSiteCachesIfStale(now = Date.now()) {
  if (now - checkedAt < PHIS_SITE_CACHE_CHECK_MS) return;
  if (!pending) {
    checkedAt = now;
    pending = check()
      .catch((error) => {
        logRuntimeEvent("warn", "site.cache_signal.failed", {
          message: "Reading the Site change markers failed; cached Site rows are kept until the next look.",
          error: normalizeLogThrowable(error),
        });
      })
      .finally(() => {
        pending = null;
      });
  }
  await pending;
}
