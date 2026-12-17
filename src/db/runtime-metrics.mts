import type { Pool } from "pg";

import type { PhiRuntimeMetricSubjectKind } from "../lib/constants/runtime-metrics.ts";

/**
 * Measurements over time (DB.md, `phis.runtime_metric_samples`).
 *
 * One row per metric, subject, instance and moment. The moment is chosen by the writer and lies on a
 * five-minute boundary, so a sample written twice -- a retry, two processes of one instance -- is one row.
 */

export type PhisRuntimeMetricKey = {
  metricKey: string;
  subject: PhiRuntimeMetricSubjectKind;
  /** The Site of a Site subject; `null` for Core and the host. */
  siteId: number | null;
  instanceId: string;
};

export type PhisRuntimeMetricSample = { sampledAt: string; value: number };

/** The first sample of a moment stands; a later one for the same moment is ignored. */
export async function recordPhisRuntimeMetricSample(
  pool: Pool,
  key: PhisRuntimeMetricKey,
  sampledAt: Date,
  value: number,
): Promise<void> {
  await pool.query(
    `INSERT INTO phis.runtime_metric_samples (metric_key, subject, site_id, instance_id, sampled_at, value)
     VALUES ($1, $2::smallint, $3::smallint, $4, $5, $6::bigint)
     ON CONFLICT (metric_key, subject, (COALESCE(site_id, 0)), instance_id, sampled_at) DO NOTHING`,
    [key.metricKey, key.subject, key.siteId, key.instanceId, sampledAt, Math.round(value)],
  );
}

/** One series, oldest first, from `since` on. */
export async function readPhisRuntimeMetricSamples(
  pool: Pool,
  key: PhisRuntimeMetricKey,
  since: Date,
): Promise<PhisRuntimeMetricSample[]> {
  const { rows } = await pool.query<{ sampled_at: Date; value: string }>(
    `SELECT sampled_at, value::text AS value
       FROM phis.runtime_metric_samples
      WHERE metric_key = $1 AND subject = $2::smallint AND COALESCE(site_id, 0) = COALESCE($3::smallint, 0)
        AND instance_id = $4 AND sampled_at >= $5
      ORDER BY sampled_at`,
    [key.metricKey, key.subject, key.siteId, key.instanceId, since],
  );
  return rows.map((row) => ({ sampledAt: row.sampled_at.toISOString(), value: Number(row.value) }));
}

const PRUNE_BATCH_ROWS = 1000;
const PRUNE_MAX_BATCHES = 50;

/** Forgets samples older than `days`, oldest first and in batches; the next run goes on where this one stopped. */
export async function prunePhisRuntimeMetricSamples(
  pool: Pool,
  { days, signal }: { days: number; signal?: AbortSignal },
): Promise<number> {
  let removedTotal = 0;
  for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch += 1) {
    if (signal?.aborted) break;
    const { rowCount } = await pool.query(
      `DELETE FROM phis.runtime_metric_samples
        WHERE ctid IN (
          SELECT ctid FROM phis.runtime_metric_samples
           WHERE sampled_at < NOW() - make_interval(days => $1::int)
           ORDER BY sampled_at
           LIMIT $2::int
             FOR UPDATE SKIP LOCKED)`,
      [days, PRUNE_BATCH_ROWS],
    );
    const removed = rowCount ?? 0;
    removedTotal += removed;
    if (removed < PRUNE_BATCH_ROWS) break;
  }
  return removedTotal;
}
