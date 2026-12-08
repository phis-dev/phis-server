import "server-only";

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { getDefaultServerPhiRoot } from "@/lib/config-files";
import { logRuntimeEvent } from "@/lib/log";
import {
  resolvePhisAddonArtifactPath,
  resolvePhisAddonInstallRoot,
} from "@/lib/addons/install-root";
import { isPhisAddonCapabilityDeliverable } from "@/lib/addons/core-capabilities";
import {
  digestPhisAddonManifest,
  validatePhisAddonDesiredState,
  validatePhisAddonManifest,
} from "@/lib/addons/manifest";
import type {
  PhisAddonBuildEntry,
  PhisAddonBuildManifest,
  PhisAddonDesiredStateEntry,
  PhisAddonRuntimeModuleV1,
} from "@/lib/addons/contract";

/**
 * What this release can load, read at runtime instead of compiled in.
 *
 * The generated build manifest this replaces made the set of loadable Add-ons a property of the
 * build, which is why installing one used to mean rebuilding and restarting every tenant on the
 * instance. The set is now deployment state: `config/phis-addons.json` says what is installed, the
 * install root holds the artifacts, and the database still decides what may run.
 *
 * Nothing here weakens the rule the generated file existed for. The import specifier is derived from
 * the Add-on id under a fixed root and is never a stored string, the digest is verified against the
 * bytes before the first load, and an entry whose artifact is missing or altered is refused rather
 * than loaded.
 */

type CachedDesiredState = {
  signature: string;
  entries: PhisAddonBuildManifest;
  /** Entries left out because their stored manifest is unreadable to this release. */
  invalid: { addonId: string; issues: string[] }[];
};

let cache: CachedDesiredState | null = null;

function getDesiredStatePath() {
  return path.join(getDefaultServerPhiRoot(), "config", "phis-addons.json");
}

/** Cheap enough to do per read, and it is what lets an installation take effect without a restart. */
function readDesiredStateSignature(filePath: string) {
  try {
    const stats = statSync(filePath);
    return `${stats.size}:${stats.mtimeMs}`;
  } catch {
    return "absent";
  }
}

export class PhisAddonArtifactError extends Error {
  readonly addonId: string;
  readonly reason: "missing" | "digest-mismatch";

  constructor(addonId: string, reason: "missing" | "digest-mismatch", detail: string) {
    super(`Add-on ${addonId} artifact ${reason}: ${detail}`);
    this.name = "PhisAddonArtifactError";
    this.addonId = addonId;
    this.reason = reason;
  }
}

/**
 * Verifies the artifact against the digest the operator recorded, then loads it.
 *
 * The digest travels in the query string, which is what makes an upgrade possible at all: Node cannot
 * unload an ES module, but a different specifier is a different module, so the next dispatch after a
 * new digest reaches the new code while requests already in flight finish on the old one.
 */
async function loadArtifact(entry: PhisAddonDesiredStateEntry) {
  const installRoot = resolvePhisAddonInstallRoot(getDefaultServerPhiRoot());
  const artifactPath = resolvePhisAddonArtifactPath(
    installRoot,
    entry.addonId,
    entry.packageVersion,
  );

  let bytes: Buffer;
  try {
    bytes = readFileSync(artifactPath);
  } catch (error) {
    throw new PhisAddonArtifactError(
      entry.addonId,
      "missing",
      `${artifactPath} (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== entry.artifactDigest) {
    throw new PhisAddonArtifactError(
      entry.addonId,
      "digest-mismatch",
      `expected ${entry.artifactDigest}, found ${digest}`,
    );
  }

  const specifier = `${pathToFileURL(artifactPath).href}?v=${entry.artifactDigest}`;
  return (await import(/* turbopackIgnore: true */ specifier)) as PhisAddonRuntimeModuleV1;
}

function toBuildEntry(entry: PhisAddonDesiredStateEntry): PhisAddonBuildEntry {
  return {
    flags: entry.flags,
    manifestDigest: entry.manifestDigest,
    manifest: entry.manifest,
    load: () => loadArtifact(entry),
  };
}

export function getPhisAddonInstalledManifest(): PhisAddonBuildManifest {
  const filePath = getDesiredStatePath();
  const signature = readDesiredStateSignature(filePath);
  if (cache && cache.signature === signature) {
    return cache.entries;
  }

  let entries: PhisAddonBuildManifest = Object.freeze({});
  let invalid: { addonId: string; issues: string[] }[] = [];
  if (signature !== "absent") {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const validation = validatePhisAddonDesiredState(parsed, { tolerateInvalidManifests: true });
    invalid = validation.invalidManifests;
    if (!validation.state) {
      // An unreadable desired state is an empty one: no Add-on becomes reachable by accident.
      throw new Error(
        `Add-on desired state at ${filePath} is invalid: ${validation.issues.join("; ")}`,
      );
    }
    entries = Object.freeze(
      Object.fromEntries(
        validation.state.addons.map((entry) => [entry.addonId, toBuildEntry(entry)]),
      ),
    );
  }

  cache = { signature, entries, invalid };
  for (const entry of invalid) {
    // Offline until upgraded: the entry is left out, so nothing reaches it. Said once per state read.
    logRuntimeEvent("error", "addon.build_manifest.invalid", {
      pluginKey: entry.addonId,
      message: "The installed manifest is not readable by this Core release; the Add-on is offline until it is upgraded.",
      meta: { issues: entry.issues.slice(0, 20) },
    });
  }
  return entries;
}

/**
 * The installed Add-ons whose stored manifest this release cannot read, with why: offline
 * (`invalid_manifest`) until `phis addon upgrade` installs a build of the current contract.
 */
export function listPhisAddonInvalidInstalledManifests(): readonly { addonId: string; issues: string[] }[] {
  getPhisAddonInstalledManifest();
  return cache?.invalid ?? [];
}

/**
 * One number for the whole locally installed set.
 *
 * Section 17 has every instance report its Add-on state so a fleet running two releases is visible
 * rather than inferred. Comparing per-Add-on digests across instances would answer the same question
 * with more moving parts, so the set is digested once and compared once. It lives here rather than
 * beside either caller because the capability snapshot and the instance heartbeat must not be able to
 * report different digests for the same installation.
 */
export function getPhisAddonBuildDigest() {
  const buildState = Object.entries(getPhisAddonInstalledManifest())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([addonId, entry]) => ({
      addonId,
      flags: entry.flags,
      manifestDigest: entry.manifestDigest,
      packageVersion: entry.manifest.packageVersion,
    }));
  return createHash("sha256")
    .update(JSON.stringify(buildState))
    .digest("hex");
}

export type PhisAddonServability = "ok" | "invalid_manifest" | "missing_capability";

const servability = new WeakMap<PhisAddonBuildEntry, { digest: string; verdict: PhisAddonServability }>();

/**
 * Whether this installed build may run: its manifest validates to the digest the desired state names,
 * and every Core capability it requires is one this release delivers.
 *
 * The dispatcher, the job runner and the event drain each asked this of the same entry with the same
 * three steps, and the dispatcher asked it on every request -- a thousand-line validation plus a stable
 * JSON digest per call. The answer cannot change while the digest does not, so it is held on the entry.
 */
export function readPhisAddonServability(entry: PhisAddonBuildEntry): PhisAddonServability {
  const held = servability.get(entry);
  if (held && held.digest === entry.manifestDigest) {
    return held.verdict;
  }
  const validation = validatePhisAddonManifest(entry.manifest);
  let verdict: PhisAddonServability = "ok";
  if (!validation.manifest || digestPhisAddonManifest(validation.manifest) !== entry.manifestDigest) {
    verdict = "invalid_manifest";
  } else if (
    entry.manifest.requiredCoreCapabilities.some((capability) => !isPhisAddonCapabilityDeliverable(capability))
  ) {
    verdict = "missing_capability";
  }
  servability.set(entry, { digest: entry.manifestDigest, verdict });
  return verdict;
}

const runtimeManifestCurrent = new WeakMap<object, boolean>();

/**
 * Whether a loaded runtime module's own manifest is the one the desired state installed.
 *
 * Asked by the dispatcher of every request. The module is loaded once per process and its manifest
 * cannot change afterwards, so the digest comparison is made once per loaded module.
 */
export function isPhisAddonRuntimeManifestCurrent(entry: PhisAddonBuildEntry, runtime: object | undefined) {
  if (!runtime || typeof runtime !== "object") {
    return false;
  }
  const held = runtimeManifestCurrent.get(runtime);
  if (held !== undefined) {
    return held;
  }
  const validation = validatePhisAddonManifest((runtime as { manifest?: unknown }).manifest);
  const current = Boolean(validation.manifest) && digestPhisAddonManifest(validation.manifest!) === entry.manifestDigest;
  runtimeManifestCurrent.set(runtime, current);
  return current;
}
