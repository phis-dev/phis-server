/**
 * What `phis.runtime_metric_samples` holds (DB.md): measurements taken on a clock, one row per metric,
 * subject, instance and five-minute boundary.
 */

/** What a sample is of (`phis.runtime_metric_samples.subject`). A kind, not a set of flags: a row has exactly one. */
export const PhiRuntimeMetricSubject = {
  /** One Core serving instance. */
  Core: 1,
  /** One Site process; `site_id` names the Site. */
  Site: 2,
  /** The machine itself, for what is not one process's. */
  Host: 3,
} as const;

export type PhiRuntimeMetricSubjectKind = (typeof PhiRuntimeMetricSubject)[keyof typeof PhiRuntimeMetricSubject];

/** The resident set size of a process, in bytes. */
export const PHI_RUNTIME_METRIC_MEMORY_RSS = "memory.rss";

/** Samples lie on these boundaries, so two instances sampling in one window write one key. */
export const PHI_RUNTIME_METRIC_STEP_MS = 5 * 60_000;

/** How far back the Admin Dashboard's runtime card reads. */
export const PHI_RUNTIME_METRIC_WINDOW_MS = 6 * 60 * 60_000;

/** The five-minute boundary at or before `now`. */
export function floorPhiRuntimeMetricSlot(now: number) {
  return Math.floor(now / PHI_RUNTIME_METRIC_STEP_MS) * PHI_RUNTIME_METRIC_STEP_MS;
}
