import "server-only";

import packageJson from "../../package.json";

import { readPhisRuntimeMetricSamples, recordPhisRuntimeMetricSample } from "@/db/runtime-metrics.mts";
import { getDefaultServerPhiRoot } from "@/lib/config-files";
import {
  floorPhiRuntimeMetricSlot,
  PHI_RUNTIME_METRIC_MEMORY_RSS,
  PHI_RUNTIME_METRIC_WINDOW_MS,
  PhiRuntimeMetricSubject,
} from "@/lib/constants/runtime-metrics";
import { getPool } from "@/lib/db";
import { resolvePhisInstanceId } from "@/lib/instance-identity.mts";

/**
 * The runtime card's figures (`GET /api/site/admin/runtime`): the resident memory of one Site process and
 * of the Core instance answering, over the last six hours, from `phis.runtime_metric_samples`.
 *
 * Core writes its own sample from the instance heartbeat; a Site process reports its own
 * (`POST /api/v1/site/runtime-metrics`). Both land on the same five-minute boundary, so the two series
 * share their moments.
 */

export type PhisRuntimeMemorySample = { at: string; rssBytes: number };

export type PhisRuntimeSnapshot = {
  coreVersion: string;
  instanceId: string;
  memory: { site: PhisRuntimeMemorySample[]; core: PhisRuntimeMemorySample[] };
};

export const PHIS_RUNTIME_INSTANCE_ID_MAX = 255;

/**
 * The name a Site process reports itself under: `single`, or its unit's instance number
 * (`readPhiSiteInstanceId` in phis-ui's gateway, which prints exactly these). Free text up to the column's
 * width was accepted before, and one sample series is kept per distinct value, so a Site key could grow
 * the table by naming itself differently every five minutes. The number is capped at four digits: more
 * instances than that on one Site is not a deployment.
 */
export const PHIS_SITE_INSTANCE_ID_PATTERN = /^(?:single|[1-9]\d{0,3})$/;

/** This Core instance's own sample for the boundary at or before `now`. */
export async function recordPhisCoreMemorySample(now = Date.now()) {
  await recordPhisRuntimeMetricSample(
    getPool(),
    {
      metricKey: PHI_RUNTIME_METRIC_MEMORY_RSS,
      subject: PhiRuntimeMetricSubject.Core,
      siteId: null,
      instanceId: resolvePhisInstanceId(getDefaultServerPhiRoot()),
    },
    new Date(floorPhiRuntimeMetricSlot(now)),
    process.memoryUsage.rss(),
  );
}

/** A Site process's report, taken for the boundary at or before the moment Core received it. */
export async function recordPhisSiteMemorySample(
  input: { siteId: number; instanceId: string; rssBytes: number },
  now = Date.now(),
) {
  await recordPhisRuntimeMetricSample(
    getPool(),
    {
      metricKey: PHI_RUNTIME_METRIC_MEMORY_RSS,
      subject: PhiRuntimeMetricSubject.Site,
      siteId: input.siteId,
      instanceId: input.instanceId,
    },
    new Date(floorPhiRuntimeMetricSlot(now)),
    input.rssBytes,
  );
}

export async function readPhisRuntimeSnapshot(
  input: { siteId: number; siteInstanceId: string },
  now = Date.now(),
): Promise<PhisRuntimeSnapshot> {
  const instanceId = resolvePhisInstanceId(getDefaultServerPhiRoot());
  const since = new Date(now - PHI_RUNTIME_METRIC_WINDOW_MS);
  const read = async (key: { subject: 1 | 2; siteId: number | null; instanceId: string }) =>
    (await readPhisRuntimeMetricSamples(getPool(), { metricKey: PHI_RUNTIME_METRIC_MEMORY_RSS, ...key }, since))
      .map((sample) => ({ at: sample.sampledAt, rssBytes: sample.value }));
  const [site, core] = await Promise.all([
    read({ subject: PhiRuntimeMetricSubject.Site, siteId: input.siteId, instanceId: input.siteInstanceId }),
    read({ subject: PhiRuntimeMetricSubject.Core, siteId: null, instanceId }),
  ]);
  return { coreVersion: packageJson.version, instanceId, memory: { site, core } };
}
