import "server-only";
import { PhisAddonInstallationFlag } from "@phis/contracts/addon";

import type { PhisAddonBuildEntry, PhisAddonJobContext } from "./contract.ts";
import { buildPhisAddonCapabilities } from "./capabilities.ts";
import { isPhisAddonCapabilityDeliverable } from "./core-capabilities.ts";
import { deliverPhisAddonEvents } from "./event-delivery.ts";
import { getPhisAddonInstalledManifest, readPhisAddonServability } from "./installed.ts";
import {
  } from "./manifest.ts";
import { verifyPhisAddonRegistryState } from "./registry-state.ts";

/**
 * Running one of an Add-on's declared jobs, for one Site, now.
 *
 * Who decides that it is now is `src/lib/jobs/scheduler.ts`: every instance computes the moments a
 * job's `schedule` names and claims each by a row keyed on it, so one instance runs it however many
 * serve the stage, and an operator's `phis addon job` claims a moment of its own. This module is the
 * run itself, with no clock in it.
 *
 * A job has no actor. It is the Add-on acting on its own data rather than a person acting through it,
 * so the row-level ladder does not apply inside one, and `data:v1` writes with system authority. That
 * is also why a job is started only by the scheduler or the CLI: an Add-on able to start its own job
 * from a request would have built itself a way around the ladder.
 */

export type PhisAddonJobOutcome = {
  addonId: string;
  jobId: string;
  siteKey: string;
  runId: string;
  ok: boolean;
  error?: string;
};

export class PhisAddonJobError extends Error {}

/**
 * The installed build of an Add-on, refused unless it can serve: installed, enabled, valid, and handed
 * every Core capability it needs. Shared by jobs and commands, which both start an Add-on from the
 * shell; `refuse` makes the error the caller reports as the operator's mistake.
 */
export function requirePhisAddonServableEntry(addonId: string, refuse: (message: string) => Error): PhisAddonBuildEntry {
  const entry = getPhisAddonInstalledManifest()[addonId];
  if (!entry) {
    throw refuse(`${addonId} is not installed.`);
  }
  if ((entry.flags & PhisAddonInstallationFlag.Enabled) === 0) {
    throw refuse(`${addonId} is not enabled.`);
  }
  const servable = readPhisAddonServability(entry);
  if (servable === "invalid_manifest") {
    throw refuse(`${addonId} has an invalid build manifest.`);
  }
  if (servable === "missing_capability") {
    const missing = entry.manifest.requiredCoreCapabilities.find((capability) => !isPhisAddonCapabilityDeliverable(capability));
    throw refuse(`${addonId} requires the missing Core capability ${missing}.`);
  }
  return entry;
}

/**
 * Runs one declared job for one Site.
 *
 * The Site is required rather than optional. An Add-on's tables are Site-scoped, its settings and
 * secrets are per Site, and a job that quietly ran against "all of them at once" would have no Site to
 * bind its capabilities to. Running everywhere is the caller's loop, not a hidden one here.
 */
export async function runPhisAddonJob(input: {
  addonId: string;
  jobId: string;
  site: PhisAddonJobContext["site"];
  signal?: AbortSignal;
  /** The id of the run's ledger row, which `phis addon jobs` and the logs name it by. */
  runId: string;
}): Promise<PhisAddonJobOutcome> {
  const { addonId, jobId, site, runId } = input;
  const entry = requirePhisAddonServableEntry(addonId, (message) => new PhisAddonJobError(message));

  const descriptor = entry.manifest.jobs.find((job) => job.id === jobId);
  if (!descriptor) {
    throw new PhisAddonJobError(`${addonId} declares no job named ${jobId}.`);
  }
  // The same answer HTTP dispatch asks for: a build the registry does not describe -- above all one
  // whose migrations have not run yet -- does not get to run its job against the old schema.
  const registryState = await verifyPhisAddonRegistryState(entry, site.id);
  if (registryState === "hidden") {
    throw new PhisAddonJobError(`${addonId} is not enabled for ${site.key}.`);
  }
  if (registryState !== "ready") {
    throw new PhisAddonJobError(
      `${addonId} is not ready: the registry does not describe this build. ` +
      "Run `phis addon migrate` and `phis addon reconcile` first.",
    );
  }

  /*
   * What Core still owes this Add-on, before the job it was asked for.
   *
   * The scheduled drain settles the outbox every five minutes; this is the same settlement at the one
   * moment it matters most, because the job is likely to act on the state those events carry, and
   * settling them afterwards would leave the job working from what it knew one run ago. A failure is
   * already recorded against the row it belongs to, so nothing here stops the job from running.
   */
  await deliverPhisAddonEvents({ addonId, siteId: site.id });

  const runtimeModule = await entry.load();
  const handler = runtimeModule.phisAddon.jobHandlers?.[descriptor.handler];
  if (typeof handler !== "function") {
    throw new PhisAddonJobError(
      `${addonId} exports no job handler named ${descriptor.handler}.`,
    );
  }

  const controller = new AbortController();
  input.signal?.addEventListener("abort", () => controller.abort(), { once: true });
  const context: PhisAddonJobContext = {
    addonId,
    jobId,
    runId,
    site,
    capabilities: buildPhisAddonCapabilities({
      manifest: entry.manifest,
      manifestDigest: entry.manifestDigest,
      siteId: site.id,
      siteKey: site.key,
      actorUserId: null,
      systemAuthority: true,
      paymentAuthority: { kind: "job", id: jobId },
      signal: controller.signal,
    }),
    signal: controller.signal,
  };

  try {
    await handler(context);
    return { addonId, jobId, siteKey: site.key, runId, ok: true };
  } catch (error) {
    return {
      addonId,
      jobId,
      siteKey: site.key,
      runId,
      ok: false,
      error: error instanceof Error ? error.message : "The job failed.",
    };
  }
}
