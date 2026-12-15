import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fchownSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";

import {
  resolvePrimaryInstance,
  resolveSiteInstances,
  resolveSiteLocalInstancePaths,
  resolveSiteRuntimeDirectoryName,
  resolveSiteSourcePath,
  resolveSiteStaticPool,
  resolveSiteStaticPoolReleases,
  PHIS_SITE_INSTANCE_PORT_STEP,
  PHIS_SITE_INSTANCES_MAX,
  type SiteDeploymentRecord,
  type SiteDeploymentSettings,
  type SiteLocalInstance,
} from "../lib/site-deployment-config.ts";
import {
  addReleaseToSiteStaticPool,
  assertSiteStaticPoolWriter,
  findSiteInstanceLinks,
  pruneSiteStaticPool,
  readSiteRunningReleaseDirectories,
  readSiteRunningReleases,
  readSiteStaticPoolManifests,
  withSiteStaticPoolLock,
  type PhiSiteStaticPoolAddition,
  type PhiSiteStaticPoolPrune,
} from "../lib/site-static-pool.mts";

/**
 * A Site's instances on one host: the static pool every release adds its build files to
 * (`phis site static`, and `phis update`), draining an instance before it stops (`phis site drain`), and the
 * one Server Actions key all of a Site's builds share (`phis site actions-key`).
 *
 * The commands that run on the Site's host take the Site from the configuration alone (its key, the
 * paths `phis-config.json` and `sites.overrides` give it) and need no database.
 */

/** What these commands need of a Site: its key, from which the configuration gives every path. */
export type PhisSiteOnHost = Pick<SiteDeploymentRecord, "key">;

export type PhisSiteStaticSync = {
  pool: string;
  keepReleases: number;
  added: PhiSiteStaticPoolAddition[];
  running: string[];
} & PhiSiteStaticPoolPrune;

/**
 * Adds the given releases' build files to the Site's static pool, then keeps the newest
 * `sites.staticPoolReleases` releases and every release an instance on this host runs, and removes the
 * rest -- all under the pool's lock. `phis update` calls it with the release it built.
 */
export async function syncPhisSiteStaticPool(
  site: PhisSiteOnHost,
  settings: SiteDeploymentSettings | undefined,
  releaseDirectories: readonly string[],
): Promise<PhisSiteStaticSync> {
  const pool = resolveSiteStaticPool(site, settings);
  const keepReleases = resolveSiteStaticPoolReleases(settings);
  return withSiteStaticPoolLock(pool, async () => {
    const added: PhiSiteStaticPoolAddition[] = [];
    for (const release of releaseDirectories) {
      added.push(await addReleaseToSiteStaticPool({ pool, release }));
    }
    const running = await readSiteRunningReleases(resolveSiteLocalInstancePaths(site, settings));
    const pruned = await pruneSiteStaticPool({ pool, keepNewest: keepReleases, running });
    return { pool, keepReleases, added, running, ...pruned };
  });
}

/**
 * What `phis update` checks before it installs and builds, so that nothing it can know beforehand stops it
 * after the build: that it may write the static pool (not as root, on a host with `flock`), and that every
 * instance path of the Site on this host leads to a release -- the prune after the build reads them all.
 */
export async function checkPhisSiteStaticPoolBeforeBuild(site: PhisSiteOnHost, settings: SiteDeploymentSettings | undefined) {
  const pool = resolveSiteStaticPool(site, settings);
  if (process.platform === "win32") {
    throw new Error("phis update adds every release to the Site's static pool, locked with flock(1), which Windows does not have.");
  }
  assertSiteStaticPoolWriter(pool);
  resolveSiteStaticPoolReleases(settings);
  await readSiteRunningReleaseDirectories(resolveSiteLocalInstancePaths(site, settings));
}

/**
 * The releases the Site's instances on this host run that its static pool holds no manifest of: a web
 * server configured with `phis site config nginx|apache|caddy` answers 404 for their build files until
 * `phis site static sync` adds them. Empty where nothing runs here.
 */
export async function findPhisSiteStaticPoolGaps(site: PhisSiteOnHost, settings: SiteDeploymentSettings | undefined) {
  const pool = resolveSiteStaticPool(site, settings);
  const running = await readSiteRunningReleases(resolveSiteLocalInstancePaths(site, settings));
  if (running.length === 0) return { pool, missing: [] as string[] };
  const pooled = new Set((await readSiteStaticPoolManifests(pool)).map((manifest) => manifest.releaseId));
  return { pool, missing: running.filter((releaseId) => !pooled.has(releaseId)) };
}

function releasesRoot(site: PhisSiteOnHost, settings: SiteDeploymentSettings | undefined, sourcePath: string | undefined) {
  return path.join(sourcePath ?? resolveSiteSourcePath(site, settings), ".phis", "releases");
}

/**
 * `phis site static sync|list --key <site key>`, from the configuration alone: no database, no Site row.
 *
 * `sync` adds the releases named by `--release` (their directories under `.phis/releases`), or without it
 * the releases the Site's instances on this host run -- the directories their links lead to now, wherever
 * those lie -- which a pool needs before a web server serves from it for the first time, and before an
 * instance goes back to a release the pool no longer holds; then it prunes. `list` reads the manifests.
 */
export async function runPhisSiteStaticCommand(input: {
  action: string | undefined;
  siteKey: string;
  settings: SiteDeploymentSettings | undefined;
  releases: readonly string[];
  sourcePath: string | undefined;
  json: boolean;
  printJson: (value: unknown) => void;
}) {
  const { action, settings, json } = input;
  const site = { key: readSiteKey(input.siteKey) };
  if (action === "list") {
    const pool = resolveSiteStaticPool(site, settings);
    const keepReleases = resolveSiteStaticPoolReleases(settings);
    const running = new Set(await readSiteRunningReleases(resolveSiteLocalInstancePaths(site, settings)));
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
  let directories: string[];
  if (input.releases.length > 0) {
    const root = releasesRoot(site, settings, input.sourcePath);
    directories = input.releases.map((releaseId) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(releaseId)) throw new Error(`Not a release id: ${releaseId}.`);
      const directory = path.join(root, releaseId);
      if (!existsSync(path.join(directory, "release.json"))) throw new Error(`No release ${releaseId} in ${root}.`);
      return directory;
    });
  } else {
    const running = await readSiteRunningReleaseDirectories(resolveSiteLocalInstancePaths(site, settings));
    if (running.length === 0) {
      throw new Error(`No instance of ${site.key} on this host links a release; name one with --release <id>.`);
    }
    directories = running.map((release) => release.directory);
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

/** A port on this host that something else listens on: another Site's instance, or a Core stage. */
export type PhisTakenPort = { port: number; owner: string };

/**
 * The ports other Sites take on this host: every configured instance's, and the numbered instances'
 * (`<instance path>@<n>` on disk, port + 100 * (n - 1)) of those whose instances are here. A numbered
 * instance exists once its link does; `phis site config systemd --instances` is rendered before the links
 * are made, so the Site being configured is checked against the others' links, and they against its own
 * the next time one of them is configured.
 */
export async function listPhisOtherSitesPorts(
  site: Pick<SiteDeploymentRecord, "key">,
  others: readonly SiteDeploymentRecord[],
  settings: SiteDeploymentSettings | undefined,
): Promise<PhisTakenPort[]> {
  const taken: PhisTakenPort[] = [];
  for (const other of others) {
    if (other.key === site.key) continue;
    for (const instance of resolveSiteInstances(other, settings)) {
      if (instance.port !== null) taken.push({ port: instance.port, owner: `Site ${other.key}` });
    }
    const primary = resolvePrimaryInstance(other, settings);
    if (primary.port === null) continue;
    for (const link of await findSiteInstanceLinks(resolveSiteLocalInstancePaths(other, settings))) {
      if (link.number === null || link.number > PHIS_SITE_INSTANCES_MAX) continue;
      taken.push({ port: primary.port + PHIS_SITE_INSTANCE_PORT_STEP * (link.number - 1), owner: `instance ${link.number} of Site ${other.key}` });
    }
  }
  return taken;
}

/**
 * `--instances`: the first of the numbered instances' ports that something else on this host takes -- an
 * other Site's instance, numbered ones included, or a Core stage -- as the error that names both; null
 * where none does. A Site whose ports lie closer than that sets its instances' ports itself
 * (`phis site config add`).
 */
export function findPhisSiteInstancePortClash(
  site: Pick<SiteDeploymentRecord, "key">,
  instances: readonly SiteLocalInstance[],
  taken: readonly PhisTakenPort[],
) {
  for (const instance of instances) {
    const clash = taken.find((entry) => entry.port === instance.port);
    if (clash) return `Instance ${instance.number} of ${site.key} would listen on ${instance.port}, the port of ${clash.owner}.`;
  }
  return null;
}

function readSiteKey(value: string) {
  const siteKey = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(siteKey)) throw new Error(`Not a site key: ${value}.`);
  return siteKey;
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
  const siteKey = readSiteKey(input.siteKey);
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

const SERVER_ACTIONS_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/u;

/**
 * Writes a new key to `file` through a descriptor opened with O_EXCL, mode 0600, owned by `owner` when
 * this runs as root; the file is removed again if the write fails. Never printed.
 */
function writeServerActionsKeyFile(file: string, owner: { uid: number; gid: number }) {
  const descriptor = openSync(file, "wx", 0o600);
  let written = false;
  try {
    fchmodSync(descriptor, 0o600);
    if (process.getuid?.() === 0) fchownSync(descriptor, owner.uid, owner.gid);
    writeSync(descriptor, randomBytes(32).toString("base64"));
    written = true;
  } finally {
    closeSync(descriptor);
    if (!written) rmSync(file, { force: true });
  }
}

/**
 * The Site's Server Actions key (`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`, 32 random bytes in base64), made
 * once and read by every `phis update` after.
 *
 * Next salts every Server Action's id with it, and writes it into the build: the server's
 * `.next/server/server-reference-manifest.json` (`encryptionKey`), which a release carries, and the build
 * cache's `.next/cache/.rscinfo`. So the key file stays out of a release, but the key does not; a release's
 * directories are closed to everyone but the Site's account and group for that (`phis update`,
 * site-scaffold.mts). Left to Next, the key is regenerated every 14 days, and from then on two releases
 * neither read each other's encrypted arguments nor know each other's actions. With one key per Site, every
 * release -- and every instance, whichever release it runs -- shares both, so a page an instance on the
 * previous release rendered still works against one on the next while a rollout runs. Never printed; the
 * build reads it from its environment.
 */
export function ensurePhisSiteServerActionsKey(siteRoot: string): { file: string; created: boolean; key: string } {
  const file = path.join(siteRoot, PHIS_SITE_SERVER_ACTIONS_KEY_FILE);
  let created = false;
  if (!existsSync(file)) {
    // The Site's account, as the transport key `phis init` writes beside it.
    writeServerActionsKeyFile(file, statSync(path.dirname(file)));
    created = true;
  }
  return { file, created, key: readServerActionsKey(file) };
}

function readServerActionsKey(file: string) {
  const key = readFileSync(file, "utf8").trim();
  if (!SERVER_ACTIONS_KEY_PATTERN.test(key) || Buffer.from(key, "base64").length !== 32) {
    throw new Error(`${file} does not hold a Server Actions key (32 bytes in base64); remove it and run phis update again.`);
  }
  return key;
}

/**
 * `phis site actions-key rotate --key <site key> [--path <site source path>]`: replaces the Site's Server
 * Actions key with a new one, never printed, owned and moded as the one it replaces (written beside it
 * and renamed over it, so a build never reads half a key).
 *
 * Nothing running changes: every release carries the key it was built with. The new key reaches the next
 * `phis update`'s release, and takes effect once every instance runs a release built with it -- the next
 * full rollout. Until then instances on releases built before and after answer each other's Server Actions
 * as they do across any change of actions: unknown, and `@phis/ui` reloads the page once. A Site without
 * a key yet has nothing to rotate; `phis update` makes the first one.
 */
export function rotatePhisSiteServerActionsKey(input: {
  siteKey: string;
  settings: SiteDeploymentSettings | undefined;
  sourcePath: string | undefined;
  json: boolean;
  printJson: (value: unknown) => void;
}) {
  const siteKey = readSiteKey(input.siteKey);
  const siteRoot = input.sourcePath ?? resolveSiteSourcePath({ key: siteKey }, input.settings);
  const file = path.join(siteRoot, PHIS_SITE_SERVER_ACTIONS_KEY_FILE);
  if (!existsSync(file)) {
    throw new Error(`${file} does not exist: ${siteKey} has no Server Actions key yet, which phis update makes.`);
  }
  readServerActionsKey(file);
  const current = statSync(file);
  const uid = process.getuid?.();
  if (uid !== undefined && uid !== 0 && uid !== current.uid) {
    throw new Error(`${file} belongs to uid ${current.uid}; rotate it as that account or as root, so the new key is owned as the old one.`);
  }
  const pending = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeServerActionsKeyFile(pending, current);
  try {
    readServerActionsKey(pending);
    renameSync(pending, file);
  } catch (error) {
    rmSync(pending, { force: true });
    throw error;
  }
  if (input.json) {
    input.printJson({ ok: true, action: "site.actions-key.rotate", site: siteKey, file });
    return;
  }
  console.log(`Wrote a new Server Actions key for ${siteKey} to ${file}.`);
  console.log("  Running instances keep the key their release was built with. The next phis update builds with the new one;");
  console.log("  it takes effect with the next full rollout, once every instance runs a release built after this.");
}
