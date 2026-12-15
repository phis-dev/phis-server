import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * A Site's static pool: Next's build files (`.next/static`) of several releases side by side, so that
 * instances on different releases can stand behind one web server (PHIS-SITE-HOST-ARCHITECTURE §3 b).
 *
 * The web server sends `/_next/static/` from here, not from one instance's release. During a staggered
 * rollout a page rendered by an instance still on the previous release names that release's files, and a
 * browser holding a page of the previous release asks for them after the switch; both find them here.
 *
 * Layout, under the pool directory (`resolveSiteStaticPool`, by default `<source path>/static-pool`):
 *
 *     _next/static/...          the files, exactly as `/_next/static/...` addresses them
 *     releases/<release>.json   one manifest per release: every file it brought, with size and SHA-256
 *
 * The pool's root is laid out as an asset prefix's origin is (`<assetPrefix>/_next/static/...`), so the
 * same tree copied to a bucket behind a CDN is what a Site built with `assetPrefix` reads; the web server
 * then has no `/_next/static/` location at all (Owner 15.12.: several hosts serve the files from S3).
 *
 * Files are only ever added, never overwritten: their names carry a content hash, or sit under the build's
 * own id. A name that arrives again with other bytes is refused -- a release would otherwise change what a
 * running one serves. The `.br` and `.gz` copies `phis update` writes are the exception: they are derived
 * from an original of the same name and bytes, and the copy already in the pool serves as well, so it stays.
 * A file is removed only when no kept release names it (`pruneSiteStaticPool`).
 */

export const PHIS_STATIC_POOL_FILES = path.join("_next", "static");
const MANIFESTS = "releases";
const MANIFEST_VERSION = 1;
/** A release id as `phis update` names it: also a file name here, so nothing that walks out of the pool. */
const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export type PhiSiteStaticPoolFile = { path: string; size: number; sha256: string };

export type PhiSiteStaticPoolManifest = {
  version: typeof MANIFEST_VERSION;
  releaseId: string;
  buildId: string;
  files: PhiSiteStaticPoolFile[];
};

export type PhiSiteStaticPoolAddition = {
  releaseId: string;
  buildId: string;
  /** Files the release brings, compressed copies included. */
  files: number;
  /** Of those, the ones that were not in the pool yet. */
  copied: number;
};

export type PhiSiteStaticPoolPrune = {
  /** Releases whose files stay: the newest `keepNewest`, and every release an instance runs. */
  kept: string[];
  removedReleases: string[];
  removedFiles: number;
};

function assertReleaseId(releaseId: unknown): asserts releaseId is string {
  if (typeof releaseId !== "string" || !RELEASE_ID_PATTERN.test(releaseId)) {
    throw new Error(`Not a release id: ${JSON.stringify(releaseId)}.`);
  }
}

function isCompressedCopy(relative: string) {
  return relative.endsWith(".br") || relative.endsWith(".gz");
}

async function sha256Of(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function exists(target: string) {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Every regular file below `root`, as paths relative to it with `/`, sorted. A link or a device is refused. */
async function listFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) found.push(path.relative(root, full).split(path.sep).join("/"));
      else throw new Error(`${full} is neither a file nor a directory; the static pool takes files only.`);
    }
  }
  await walk(root);
  return found.sort();
}

/** The release's `release.json` (`phis update`), and where its `.next/static` is. */
async function readRelease(releaseDirectory: string) {
  const directory = await realpath(releaseDirectory);
  const parsed = JSON.parse(await readFile(path.join(directory, "release.json"), "utf8")) as {
    releaseId?: unknown;
    buildId?: unknown;
    appDirectory?: unknown;
  };
  assertReleaseId(parsed.releaseId);
  if (typeof parsed.buildId !== "string" || !parsed.buildId) {
    throw new Error(`${directory}/release.json names no buildId.`);
  }
  const appDirectory = typeof parsed.appDirectory === "string" ? parsed.appDirectory : "";
  return {
    releaseId: parsed.releaseId,
    buildId: parsed.buildId,
    staticDirectory: path.join(directory, appDirectory, ".next", "static"),
  };
}

async function writeFileAtomic(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(pending, content);
  await rename(pending, file);
}

/**
 * Puts a file into the pool without ever replacing one: copied beside its place, then linked in, which
 * fails rather than overwrite when another writer got there first.
 */
async function placeFile(source: string, target: string) {
  await mkdir(path.dirname(target), { recursive: true });
  const pending = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await copyFile(source, pending);
  try {
    await link(pending, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(pending);
  }
}

/**
 * Adds one release's `.next/static` to the pool and records its manifest. Idempotent: a release added
 * again copies nothing and writes the same manifest.
 */
export async function addReleaseToSiteStaticPool(input: {
  pool: string;
  release: string;
}): Promise<PhiSiteStaticPoolAddition> {
  const release = await readRelease(input.release);
  const filesRoot = path.join(input.pool, PHIS_STATIC_POOL_FILES);
  const entries: PhiSiteStaticPoolFile[] = [];
  const missing: string[] = [];
  for (const relative of await listFiles(release.staticDirectory)) {
    const source = path.join(release.staticDirectory, relative);
    const target = path.join(filesRoot, relative);
    const size = (await lstat(source)).size;
    let sha256 = await sha256Of(source);
    if (await exists(target)) {
      const pooled = await sha256Of(target);
      if (pooled !== sha256) {
        if (!isCompressedCopy(relative)) {
          throw new Error(
            `${relative} of release ${release.releaseId} differs from the file of that name in ${filesRoot}. `
              + "Names under .next/static carry their content's hash; nothing in the pool is replaced.",
          );
        }
        // Another compression of the same original: the one in the pool stays and is what this release serves.
        sha256 = pooled;
      }
      entries.push({ path: relative, size: (await lstat(target)).size, sha256 });
      continue;
    }
    entries.push({ path: relative, size, sha256 });
    missing.push(relative);
  }
  const manifest: PhiSiteStaticPoolManifest = {
    version: MANIFEST_VERSION,
    releaseId: release.releaseId,
    buildId: release.buildId,
    files: entries,
  };
  // The manifest first: a prune running meanwhile keeps what this release is about to bring.
  await writeFileAtomic(
    path.join(input.pool, MANIFESTS, `${release.releaseId}.json`),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  for (const relative of missing) {
    await placeFile(path.join(release.staticDirectory, relative), path.join(filesRoot, relative));
  }
  return { releaseId: release.releaseId, buildId: release.buildId, files: entries.length, copied: missing.length };
}

/** The manifests in the pool, newest release first (release ids begin with their time). */
export async function readSiteStaticPoolManifests(pool: string): Promise<PhiSiteStaticPoolManifest[]> {
  const directory = path.join(pool, MANIFESTS);
  if (!(await exists(directory))) return [];
  const manifests: PhiSiteStaticPoolManifest[] = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json"))) {
    const manifest = JSON.parse(await readFile(path.join(directory, name), "utf8")) as PhiSiteStaticPoolManifest;
    if (manifest.version !== MANIFEST_VERSION || `${manifest.releaseId}.json` !== name || !Array.isArray(manifest.files)) {
      throw new Error(`${path.join(directory, name)} is not a static pool manifest of version ${MANIFEST_VERSION}.`);
    }
    assertReleaseId(manifest.releaseId);
    manifests.push(manifest);
  }
  return manifests.sort((left, right) => (left.releaseId < right.releaseId ? 1 : left.releaseId > right.releaseId ? -1 : 0));
}

/** Removes the directories below `root` that the removals left empty, deepest first; never `root` itself. */
async function removeEmptyDirectories(root: string, directory = root): Promise<boolean> {
  let empty = true;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && await removeEmptyDirectories(root, path.join(directory, entry.name))) continue;
    empty = false;
  }
  if (empty && directory !== root) await rmdir(directory);
  return empty;
}

/**
 * Keeps the newest `keepNewest` releases and every release in `running`, and removes every other
 * manifest and every file no kept manifest names -- a file left by an addition that never finished
 * included.
 */
export async function pruneSiteStaticPool(input: {
  pool: string;
  keepNewest: number;
  running: readonly string[];
}): Promise<PhiSiteStaticPoolPrune> {
  if (!Number.isInteger(input.keepNewest) || input.keepNewest < 1) {
    throw new Error(`The static pool keeps at least one release, not ${input.keepNewest}.`);
  }
  const manifests = await readSiteStaticPoolManifests(input.pool);
  const running = new Set(input.running);
  const kept = manifests.filter((manifest, index) => index < input.keepNewest || running.has(manifest.releaseId));
  const keptIds = new Set(kept.map((manifest) => manifest.releaseId));
  const removedReleases = manifests.filter((manifest) => !keptIds.has(manifest.releaseId)).map((manifest) => manifest.releaseId);
  for (const releaseId of removedReleases) {
    await unlink(path.join(input.pool, MANIFESTS, `${releaseId}.json`));
  }
  const referenced = new Set(kept.flatMap((manifest) => manifest.files.map((file) => file.path)));
  const filesRoot = path.join(input.pool, PHIS_STATIC_POOL_FILES);
  let removedFiles = 0;
  if (await exists(filesRoot)) {
    for (const relative of await listFiles(filesRoot)) {
      if (referenced.has(relative)) continue;
      await unlink(path.join(filesRoot, ...relative.split("/")));
      removedFiles += 1;
    }
    await removeEmptyDirectories(filesRoot);
  }
  return { kept: kept.map((manifest) => manifest.releaseId), removedReleases, removedFiles };
}

/**
 * The releases a Site's instances run on this host: what each instance path links to, and the numbered
 * instance paths beside it (`<instance path>@<n>`, `phis site config systemd --instances`). A path that does
 * not exist runs nothing.
 */
export async function readSiteRunningReleases(instancePaths: readonly string[]): Promise<string[]> {
  const candidates = new Set<string>();
  for (const instancePath of instancePaths) {
    const resolved = path.resolve(instancePath);
    candidates.add(resolved);
    const parent = path.dirname(resolved);
    if (!(await exists(parent))) continue;
    const numbered = new RegExp(`^${path.basename(resolved).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}@\\d+$`, "u");
    for (const name of await readdir(parent)) {
      if (numbered.test(name)) candidates.add(path.join(parent, name));
    }
  }
  const releases = new Set<string>();
  for (const candidate of [...candidates].sort()) {
    if (!(await exists(candidate))) continue;
    releases.add((await readRelease(candidate)).releaseId);
  }
  return [...releases].sort();
}
