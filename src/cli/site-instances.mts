import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fchownSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";

import {
  resolveSiteInstances,
  resolveSiteRuntimeDirectoryName,
  resolveSiteSource,
  resolveSiteStaticPool,
  resolveSiteStaticPoolReleases,
  PHIS_SITE_INSTANCES_MAX,
  type SiteDeploymentRecord,
  type SiteDeploymentSettings,
} from "../lib/site-deployment-config.ts";
import {
  addReleaseToSiteStaticPool,
  pruneSiteStaticPool,
  readSiteRunningReleases,
  readSiteStaticPoolManifests,
  type PhiSiteStaticPoolAddition,
  type PhiSiteStaticPoolPrune,
} from "../lib/site-static-pool.mts";

/**
 * A Site's instances on one host: the static pool every release adds its build files to
 * (`phis site static`, and `phis update`), draining an instance before it stops (`phis site drain`), and the
 * one Server Actions key all of a Site's builds share.
 */

export type PhisSiteStaticSync = {
  pool: string;
  keepReleases: number;
  added: PhiSiteStaticPoolAddition[];
  running: string[];
} & PhiSiteStaticPoolPrune;

/** The paths of the Site's instances on this host; the numbered ones beside them are found from these. */
function localInstancePaths(site: SiteDeploymentRecord, settings?: SiteDeploymentSettings) {
  return resolveSiteInstances(site, settings)
    .filter((instance) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(instance.host.trim().toLowerCase()))
    .map((instance) => instance.path);
}

/**
 * Adds the given releases' build files to the Site's static pool, then keeps the newest
 * `sites.staticPoolReleases` releases and every release an instance on this host runs, and removes the
 * rest. `phis update` calls it with the release it built.
 */
export async function syncPhisSiteStaticPool(
  site: SiteDeploymentRecord,
  settings: SiteDeploymentSettings | undefined,
  releaseDirectories: readonly string[],
): Promise<PhisSiteStaticSync> {
  const pool = resolveSiteStaticPool(site, settings);
  const keepReleases = resolveSiteStaticPoolReleases(settings);
  const added: PhiSiteStaticPoolAddition[] = [];
  for (const release of releaseDirectories) {
    added.push(await addReleaseToSiteStaticPool({ pool, release }));
  }
  const running = await readSiteRunningReleases(localInstancePaths(site, settings));
  const pruned = await pruneSiteStaticPool({ pool, keepNewest: keepReleases, running });
  return { pool, keepReleases, added, running, ...pruned };
}

function releasesRoot(site: SiteDeploymentRecord, settings: SiteDeploymentSettings | undefined, sourcePath: string | undefined) {
  return path.join(sourcePath ?? resolveSiteSource(site, settings).path, ".phis", "releases");
}

/**
 * `phis site static sync|list --key <site key>`.
 *
 * `sync` adds the releases named by `--release` (their directories under `.phis/releases`), or without it
 * the releases the Site's instances on this host run -- what a pool needs before a web server serves from
 * it for the first time, and before an instance goes back to a release the pool no longer holds -- and
 * prunes. `list` reads the manifests.
 */
export async function runPhisSiteStaticCommand(input: {
  action: string | undefined;
  site: SiteDeploymentRecord;
  settings: SiteDeploymentSettings | undefined;
  releases: readonly string[];
  sourcePath: string | undefined;
  json: boolean;
  printJson: (value: unknown) => void;
}) {
  const { action, site, settings, json } = input;
  if (action === "list") {
    const pool = resolveSiteStaticPool(site, settings);
    const keepReleases = resolveSiteStaticPoolReleases(settings);
    const running = new Set(await readSiteRunningReleases(localInstancePaths(site, settings)));
    const releases = (await readSiteStaticPoolManifests(pool)).map((manifest) => ({
      releaseId: manifest.releaseId,
      buildId: manifest.buildId,
      files: manifest.files.length,
      running: running.has(manifest.releaseId),
    }));
    if (json) {
      input.printJson({ ok: true, action: "site.static.list", site: site.key, pool, keepReleases, releases });
      return;
    }
    console.log(`Static pool of ${site.key}: ${pool} (keeps the newest ${keepReleases} and every running release)`);
    if (releases.length === 0) console.log("  empty; phis update or phis site static sync fills it.");
    for (const release of releases) {
      console.log(`  ${release.releaseId}  ${release.files} files${release.running ? "  running" : ""}`);
    }
    return;
  }
  if (action !== "sync") throw new Error("Unsupported site static command; use sync or list.");
  const root = releasesRoot(site, settings, input.sourcePath);
  let directories: string[];
  if (input.releases.length > 0) {
    directories = input.releases.map((releaseId) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(releaseId)) throw new Error(`Not a release id: ${releaseId}.`);
      const directory = path.join(root, releaseId);
      if (!existsSync(path.join(directory, "release.json"))) throw new Error(`No release ${releaseId} in ${root}.`);
      return directory;
    });
  } else {
    const running = await readSiteRunningReleases(localInstancePaths(site, settings));
    if (running.length === 0) {
      throw new Error(`No instance of ${site.key} on this host links a release; name one with --release <id>.`);
    }
    directories = running.map((releaseId) => path.join(root, releaseId));
  }
  const result = await syncPhisSiteStaticPool(site, settings, directories);
  if (json) {
    input.printJson({ ok: true, action: "site.static.sync", site: site.key, ...result });
    return;
  }
  for (const entry of result.added) {
    console.log(`Added release ${entry.releaseId} to ${result.pool}: ${entry.files} files, ${entry.copied} new.`);
  }
  console.log(
    `  Kept ${result.kept.length} release(s) (${result.kept.join(", ") || "none"}); removed ${result.removedReleases.length} `
      + `release(s) and ${result.removedFiles} file(s).`,
  );
}

/** The file a drained instance's readiness reads, in the runtime directory its unit has (systemd: under /run). */
function drainFile(runRoot: string, siteKey: string, instance: number | undefined) {
  return path.join(runRoot, resolveSiteRuntimeDirectoryName(siteKey, instance), "drain");
}

function readInstanceFlag(value: string | undefined) {
  if (value === undefined) return undefined;
  const instance = Number(value);
  if (!Number.isInteger(instance) || instance < 1 || instance > PHIS_SITE_INSTANCES_MAX || String(instance) !== value.trim()) {
    throw new Error(`--instance takes an instance number from 1 to ${PHIS_SITE_INSTANCES_MAX}, not "${value}".`);
  }
  return instance;
}

/**
 * `phis site drain|undrain --key <site key> [--instance <n>]`: takes one Site instance on this host out of
 * rotation, or back. The instance's readiness (`GET /api/site/ready`, `@phis/ui`) answers 503 while the file
 * this leaves in its runtime directory exists; a balancer that probes it (Apache's `mod_proxy_hcheck`,
 * Caddy's health checks, a load balancer) stops sending, and a rollout script waits for it. systemd removes
 * the directory when the instance stops, so a restart brings the instance back by itself. Without
 * `--instance`, the Site's single unit (`phis site config systemd`); with it, instance n of the template
 * unit (`--instances`). Needs neither the database nor the Site row: it runs where the instance runs.
 */
export function runPhisSiteDrainCommand(input: {
  drain: boolean;
  siteKey: string;
  instance: string | undefined;
  json: boolean;
  printJson: (value: unknown) => void;
  /** Where systemd puts runtime directories; a test names its own. */
  runRoot?: string;
}) {
  const siteKey = input.siteKey.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(siteKey)) throw new Error(`Not a site key: ${input.siteKey}.`);
  const instance = readInstanceFlag(input.instance);
  const file = drainFile(input.runRoot ?? "/run", siteKey, instance);
  const directory = path.dirname(file);
  if (!existsSync(directory)) {
    throw new Error(
      `${directory} does not exist: the instance is not running, or its unit has no RuntimeDirectory=`
        + ` (phis site config systemd --key ${siteKey}${instance === undefined ? "" : " --instances <n>"} writes it).`,
    );
  }
  let changed: boolean;
  if (input.drain) {
    changed = !existsSync(file);
    if (changed) {
      const descriptor = openSync(file, "wx", 0o644);
      closeSync(descriptor);
    }
  } else {
    changed = existsSync(file);
    rmSync(file, { force: true });
  }
  const action = input.drain ? "site.drain" : "site.undrain";
  if (input.json) {
    input.printJson({ ok: true, action, site: siteKey, instance: instance ?? null, file, changed });
    return;
  }
  const name = instance === undefined ? siteKey : `${siteKey} instance ${instance}`;
  console.log(input.drain
    ? `${changed ? "Drained" : "Already drained:"} ${name}; GET /api/site/ready answers 503 until it restarts or is undrained.`
    : `${changed ? "Undrained" : "Not drained:"} ${name}; GET /api/site/ready answers 200 again.`);
}

/**
 * Where a Site keeps the key Next encrypts Server Action arguments with, beside its transport key:
 * `config/next-server-actions-key`, mode 0600, ignored by git.
 */
export const PHIS_SITE_SERVER_ACTIONS_KEY_FILE = "config/next-server-actions-key";

/**
 * The Site's Server Actions key (`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, 32 random bytes in base64), made
 * once and read by every `phis update` after.
 *
 * Next writes the key into each build's server manifest, and salts every Server Action's id with it. Left
 * to Next, the key is regenerated every 14 days (`.next/cache/.rscinfo`), and from then on two releases
 * neither read each other's encrypted arguments nor know each other's actions. With one key per Site, every
 * release -- and every instance, whichever release it runs -- shares both, so a page an instance on the
 * previous release rendered still works against one on the next while a rollout runs. Never printed; the
 * build reads it from its environment.
 */
export function ensurePhisSiteServerActionsKey(siteRoot: string): { file: string; created: boolean; key: string } {
  const file = path.join(siteRoot, PHIS_SITE_SERVER_ACTIONS_KEY_FILE);
  let created = false;
  if (!existsSync(file)) {
    const configDirectory = statSync(path.dirname(file));
    const descriptor = openSync(file, "wx", 0o600);
    let written = false;
    try {
      fchmodSync(descriptor, 0o600);
      // The Site's account, as the transport key `phis init` writes beside it.
      if (process.getuid?.() === 0) fchownSync(descriptor, configDirectory.uid, configDirectory.gid);
      writeSync(descriptor, randomBytes(32).toString("base64"));
      written = true;
    } finally {
      closeSync(descriptor);
      if (!written) rmSync(file, { force: true });
    }
    created = true;
  }
  const key = readFileSync(file, "utf8").trim();
  if (!/^[A-Za-z0-9+/]{43}=$/u.test(key) || Buffer.from(key, "base64").length !== 32) {
    throw new Error(`${file} does not hold a Server Actions key (32 bytes in base64); remove it and run phis update again.`);
  }
  return { file, created, key };
}
