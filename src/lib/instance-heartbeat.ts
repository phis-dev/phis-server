import "server-only";

import { PHIS_CORE_CAPABILITIES } from "@/lib/addons/core-capabilities";
import {
  getPhisAddonBuildDigest,
  getPhisAddonInstalledManifest,
} from "@/lib/addons/installed";
import { getDefaultServerPhiRoot } from "@/lib/config-files";
import { resolvePhisInstanceId } from "@/lib/instance-identity.mts";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { isPhiSecretStoreReadable } from "@/lib/secrets/resolver";
import {
  readPhisServerInstanceDrained,
  recordPhisServerInstance,
  type PhisServerInstanceReport,
} from "@/db/server-instances.mts";
import { getPool } from "@/lib/db";
import { floorPhiRuntimeMetricSlot } from "@/lib/constants/runtime-metrics";
import { recordPhisCoreMemorySample } from "@/lib/runtime-metrics";

/**
 * How often an instance says it is still here.
 *
 * The interval is documentation for the operator rather than a promise: it decides how quickly a
 * process that died without draining stops looking ready, and nothing schedules work off it. A reader
 * decides for itself what counts as stale, which is why that threshold is its argument and not a
 * constant shared with this one.
 */
export const PHIS_INSTANCE_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * What this instance holds, as opposed to what the registry says the installation wants.
 *
 * Everything here is read locally on purpose. The whole point of the report is that it can disagree
 * with the shared registry -- an instance that has not received an artifact must be able to say so, and
 * a report assembled from the database could not.
 */
export function buildPhisInstanceReport(): PhisServerInstanceReport {
  const installed = getPhisAddonInstalledManifest();

  const addonPackages: Record<string, string> = {};
  const capabilityDigests: Record<string, string> = {};
  for (const capability of PHIS_CORE_CAPABILITIES) {
    capabilityDigests[capability.id] = capability.interfaceDigest;
  }
  for (const [addonId, entry] of Object.entries(installed)) {
    addonPackages[addonId] = entry.manifest.packageVersion;
    for (const capability of entry.manifest.capabilities) {
      capabilityDigests[capability.id] = capability.interfaceDigest;
    }
  }

  return {
    instanceId: resolvePhisInstanceId(getDefaultServerPhiRoot()),
    releaseBuildId: readReleaseBuildId(),
    addonManifestDigest: getPhisAddonBuildDigest(),
    addonPackages,
    capabilityDigests,
    // Section 16: an instance that cannot resolve its root key answers no requests rather than failing
    // every one that needs a secret, so it must not report itself ready either.
    ready: isPhiSecretStoreReadable(),
  };
}

function readReleaseBuildId() {
  return process.env.PHIS_RELEASE_ID?.trim() || "unknown";
}

let timer: NodeJS.Timeout | null = null;

type PhisInstanceState = {
  fresh: boolean;
  lastBeatAt: number;
  drained: boolean;
  drainCheckedAt: number;
  drainCheck: Promise<void> | null;
  /** The five-minute boundary this instance last wrote its memory sample for (0: none yet). */
  sampledSlot: number;
};

/**
 * What this process last learned about itself: whether a heartbeat got through, and whether it was
 * drained. Held on the process under a registered symbol rather than in this module: the heartbeat runs
 * from `instrumentation.ts` and `/api/v1/ready` from a route, and Next bundles the two apart, each with a
 * copy of this module -- a module-level object would leave the route reading a heartbeat that never ran.
 */
const PHIS_INSTANCE_STATE = Symbol.for("phis.instance-heartbeat.state");
const processState = globalThis as typeof globalThis & { [PHIS_INSTANCE_STATE]?: PhisInstanceState };
const state: PhisInstanceState = processState[PHIS_INSTANCE_STATE] ??= {
  fresh: true,
  lastBeatAt: 0,
  drained: false,
  drainCheckedAt: 0,
  drainCheck: null,
  sampledSlot: 0,
};

/**
 * How long a drain may go unseen by the readiness answer. The heartbeat learns it too, but only every
 * thirty seconds; a load balancer probing `/api/v1/ready` should stop sending within a few.
 */
export const PHIS_INSTANCE_DRAIN_CHECK_MS = 2_000;

/**
 * Writes this instance's memory once per five-minute boundary (`phis.runtime_metric_samples`). It rides
 * the heartbeat because every serving instance runs one; the job scheduler runs on one instance per stage.
 * A failed write leaves the boundary open, so the next beat tries again.
 */
async function sampleRuntime() {
  const slot = floorPhiRuntimeMetricSlot(Date.now());
  if (slot <= state.sampledSlot) {
    return;
  }
  try {
    await recordPhisCoreMemorySample(slot);
    state.sampledSlot = slot;
  } catch (error) {
    logRuntimeEvent("error", "instance.runtime_sample.failed", {
      error: normalizeLogThrowable(error),
    });
  }
}

async function beat() {
  try {
    const recorded = await recordPhisServerInstance(getPool(), buildPhisInstanceReport(), { fresh: state.fresh });
    state.fresh = false;
    state.lastBeatAt = Date.now();
    state.drained = recorded.drained;
    await sampleRuntime();
  } catch (error) {
    // A heartbeat that cannot reach the database is not a reason to stop serving what does not need it.
    // The next tick retries, and until one succeeds the row simply goes stale, which is the honest
    // report: nobody can currently confirm this instance.
    logRuntimeEvent("error", "instance.heartbeat.failed", {
      error: normalizeLogThrowable(error),
    });
  }
}

/**
 * Starts reporting this instance.
 *
 * The timer is unreferenced so it never holds the process open by itself. There is deliberately no
 * shutdown handler here: Next installs its own signal handling and exits, and a handler racing it would
 * usually lose and always look as though it had not. Withdrawing readiness on the way down is
 * `phis instance drain`, run by whatever stops the process -- which is also the right order, because
 * traffic should stop before the process does. Until that runs, or where nothing runs it, the staleness
 * window is what says an instance is gone.
 */
export function startPhisInstanceHeartbeat() {
  if (timer) {
    return;
  }

  void beat();
  timer = setInterval(() => {
    void beat();
  }, PHIS_INSTANCE_HEARTBEAT_INTERVAL_MS);
  timer.unref();
}

export type PhisInstanceReadiness = { ready: boolean; instanceId: string; release: string };

/**
 * Whether this instance should receive traffic (`GET /api/v1/ready`): its secret store is readable, a
 * heartbeat got through within three intervals, and nobody drained it. Answered from what the process
 * holds; the one read is of its own row, by key, at most every `PHIS_INSTANCE_DRAIN_CHECK_MS`, shared by
 * concurrent probes, and a failed read keeps what was known -- the heartbeat's age decides an unreachable
 * database.
 */
export async function readPhisInstanceReadiness(now = Date.now()): Promise<PhisInstanceReadiness> {
  let report: PhisServerInstanceReport;
  try {
    report = buildPhisInstanceReport();
  } catch {
    // An Add-on desired state this process cannot read (`getPhisAddonInstalledManifest` throws): not
    // ready, which is a 503 for the load balancer rather than a 500. The heartbeat, which fails on the
    // same read, logs it every interval; a probe every few seconds does not repeat it.
    return {
      ready: false,
      instanceId: resolvePhisInstanceId(getDefaultServerPhiRoot()),
      release: readReleaseBuildId(),
    };
  }
  if (!state.drained && state.lastBeatAt > 0 && now - state.drainCheckedAt >= PHIS_INSTANCE_DRAIN_CHECK_MS) {
    if (!state.drainCheck) {
      state.drainCheckedAt = now;
      state.drainCheck = readPhisServerInstanceDrained(getPool(), report.instanceId)
        .then((drained) => {
          if (drained) state.drained = true;
        })
        .catch(() => undefined)
        .finally(() => {
          state.drainCheck = null;
        });
    }
    await state.drainCheck;
  }
  const beating = state.lastBeatAt > 0 && now - state.lastBeatAt <= PHIS_INSTANCE_HEARTBEAT_INTERVAL_MS * 3;
  return {
    ready: report.ready && beating && !state.drained,
    instanceId: report.instanceId,
    release: report.releaseBuildId,
  };
}
