import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, createWriteStream, mkdirSync, statSync } from "node:fs";
import { chmod, link, lstat, readdir, readFile, readlink, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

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
 *
 * Two writers never meet: adding and pruning run under `flock` on `<pool>/.lock`
 * (`withSiteStaticPoolLock`), which a rollout script can take as well (`flock <pool>/.lock ...`).
 *
 * Modes are set, never left to the umask or copied from the release: directories 2750, files 0640. The web
 * server reads the pool through its group, never through "other" -- the operator makes the pool's directory
 * `<the Site's account>:www-data` 2750 (docs/CLI.md, "Running a Site as its own user"), and the setgid bit
 * hands that group to everything made below it. The Site's account need not be in that group to make it so.
 */
export const PHIS_STATIC_POOL_DIRECTORY_MODE = 0o2750;
export const PHIS_STATIC_POOL_FILE_MODE = 0o640;
/** The setgid bit of a mode (S_ISGID), which Node's typed constants do not name. */
const SET_GROUP_ID = 0o2000;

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

/**
 * `release.json`'s `appDirectory`, read strictly: `""` for a release whose server is at its top, else a
 * relative path of plain names below the release (`phis update` writes `path.relative` of the tracing
 * root). An absolute path, a `..` or `.` segment, an empty segment or another type is an error -- the pool
 * would otherwise copy files from wherever the release file pointed.
 */
export function readReleaseAppDirectory(value: unknown, file: string) {
  if (typeof value !== "string") throw new Error(`${file} names no appDirectory (a string, "" for none).`);
  if (value === "") return "";
  const segments = value.split(/[\\/]/u);
  if (path.isAbsolute(value) || path.win32.isAbsolute(value)
    || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`${file} names appDirectory ${JSON.stringify(value)}; it must be a relative path below the release, without "..".`);
  }
  return path.join(...segments);
}

/** The release's `release.json` (`phis update`), and where its `.next/static` is. */
async function readRelease(releaseDirectory: string) {
  const directory = await realpath(releaseDirectory);
  const file = path.join(directory, "release.json");
  const parsed = JSON.parse(await readFile(file, "utf8")) as {
    releaseId?: unknown;
    buildId?: unknown;
    appDirectory?: unknown;
  };
  assertReleaseId(parsed.releaseId);
  if (typeof parsed.buildId !== "string" || !parsed.buildId) {
    throw new Error(`${file} names no buildId.`);
  }
  const appDirectory = readReleaseAppDirectory(parsed.appDirectory, file);
  return {
    releaseId: parsed.releaseId,
    buildId: parsed.buildId,
    directory,
    staticDirectory: path.join(directory, appDirectory, ".next", "static"),
  };
}

/**
 * Makes `directory` and the parents it lacks, 2750 each. Under a umask of 027 for the call, so a directory
 * below a setgid one keeps the setgid bit and the group it inherited: a chmod by an account outside that
 * group (the Site's, outside www-data) would clear the bit. A directory that inherited none -- the pool's
 * own, made here -- has this account's group, and the chmod that sets the bit keeps it.
 */
export function makeSiteStaticPoolDirectory(directory: string) {
  const previous = process.umask(0o027);
  let first: string | undefined;
  try {
    first = mkdirSync(directory, { recursive: true, mode: 0o750 });
  } finally {
    process.umask(previous);
  }
  if (!first) return;
  for (let current = directory; ; current = path.dirname(current)) {
    if ((statSync(current).mode & SET_GROUP_ID) === 0) chmodSync(current, PHIS_STATIC_POOL_DIRECTORY_MODE);
    if (current === first || path.dirname(current) === current) return;
  }
}

async function writeFileAtomic(file: string, content: string) {
  makeSiteStaticPoolDirectory(path.dirname(file));
  const pending = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(pending, content, { mode: PHIS_STATIC_POOL_FILE_MODE });
  await chmod(pending, PHIS_STATIC_POOL_FILE_MODE);
  await rename(pending, file);
}

/**
 * Puts a file into the pool without ever replacing one: copied beside its place, then linked in, which
 * fails rather than overwrite when a file of that name is there. Under the pool's lock nobody else adds;
 * a file that appeared all the same is accepted only with the same bytes.
 */
export async function placeSiteStaticPoolFile(source: string, target: string, sha256: string, relative: string) {
  makeSiteStaticPoolDirectory(path.dirname(target));
  const pending = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  // Written afresh rather than with copyFile, which gives the copy the release file's group and mode: a new
  // file takes the group of the setgid directory it is made in, the web server's.
  await pipeline(createReadStream(source), createWriteStream(pending, { flags: "wx", mode: PHIS_STATIC_POOL_FILE_MODE }));
  await chmod(pending, PHIS_STATIC_POOL_FILE_MODE);
  try {
    await link(pending, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (await sha256Of(target) !== sha256) {
      throw new Error(`${relative} appeared in ${path.dirname(target)} with other bytes while it was added; nothing in the pool is replaced.`);
    }
  } finally {
    await unlink(pending);
  }
}

/** `<pool>/.lock`, which `withSiteStaticPoolLock` holds with `flock` while the pool changes. */
export const PHIS_STATIC_POOL_LOCK_FILE = ".lock";
/** How long a writer waits for another one's lock before it gives up (`flock --wait`). */
const LOCK_WAIT_SECONDS = 300;
/** flock's exit status when the wait ran out (`--conflict-exit-code`), told apart from its own errors. */
const LOCK_TIMEOUT_EXIT = 75;

/**
 * Who may write the pool: the Site's account, never root.
 *
 * Refused rather than chowned to the source's owner, as the Server Actions key is: the key is one file
 * made with O_EXCL and chowned through its own descriptor, while the pool is a tree the Site's account
 * writes. Root creating directories and linking files in it follows every link that account placed there
 * (a directory under `_next/static` replaced by a link to /etc), so root would write wherever the Site's
 * account points; and a file root left behind is one the next run as the Site's account cannot prune.
 * `sudo -u <the source's owner> phis ...` runs it with nothing to fix up.
 */
export function assertSiteStaticPoolWriter(pool: string, uid: number | undefined = process.getuid?.()) {
  if (uid === 0) {
    throw new Error(
      `Not as root: the static pool ${pool} is the Site's account's to write. `
        + "Run this as the owner of the Site's source (sudo -u <owner> phis ...).",
    );
  }
}

/**
 * Runs `work` holding an exclusive `flock` on `<pool>/.lock`, so two `phis update` or `phis site static
 * sync` runs -- or a rollout script holding the same lock -- never add and prune at once (a prune between
 * another addition's manifest and its files would remove what it just brought).
 *
 * Node has no flock of its own, so util-linux's `flock` holds it: it locks the file and runs `cat`, which
 * waits on this process's pipe; closing the pipe -- at the end of `work`, or because this process died --
 * ends `cat` and the lock with it. Never a lock file that outlives its holder. Hosts without `flock(1)`
 * (Windows) are refused with that reason.
 */
export async function withSiteStaticPoolLock<T>(pool: string, work: () => Promise<T>): Promise<T> {
  if (process.platform === "win32") {
    throw new Error("The static pool is locked with flock(1), which Windows does not have; build and serve the Site on Linux.");
  }
  assertSiteStaticPoolWriter(pool);
  makeSiteStaticPoolDirectory(pool);
  const lockFile = path.join(pool, PHIS_STATIC_POOL_LOCK_FILE);
  // Made here rather than by flock, which would leave it to the umask.
  await writeFile(lockFile, "", { flag: "a", mode: PHIS_STATIC_POOL_FILE_MODE });
  await chmod(lockFile, PHIS_STATIC_POOL_FILE_MODE);
  const holder = spawn(
    "flock",
    // The shell named, not flock's -c: that takes $SHELL, which the service account's nologin is.
    ["--exclusive", "--wait", String(LOCK_WAIT_SECONDS), "--conflict-exit-code", String(LOCK_TIMEOUT_EXIT), lockFile,
      "/bin/sh", "-c", "echo locked && exec cat >/dev/null"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const exited = new Promise<number | null>((resolve, reject) => {
    holder.once("error", reject);
    holder.once("exit", (code) => resolve(code));
  });
  // Ending the pipe of a holder that already exited is no error of the pool's.
  holder.stdin.on("error", () => undefined);
  let stderr = "";
  holder.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  try {
    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      holder.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.includes("locked\n")) resolve();
      });
      exited.then((code) => {
        reject(new Error(code === LOCK_TIMEOUT_EXIT
          ? `${lockFile} stayed locked for ${LOCK_WAIT_SECONDS} s: another phis update or phis site static sync works on the pool.`
          : `flock on ${lockFile} failed (exit ${code ?? "signal"}): ${stderr.trim() || "no message"}.`));
      }, (error: NodeJS.ErrnoException) => {
        reject(error.code === "ENOENT"
          ? new Error("The static pool is locked with flock(1) (util-linux), which is not installed here.")
          : error);
      });
    });
    return await work();
  } finally {
    holder.stdin.end();
    await exited.catch(() => null);
  }
}

/**
 * Adds one release's `.next/static` to the pool and records its manifest. Idempotent: a release added
 * again copies nothing and writes the same manifest. The caller holds the pool's lock
 * (`withSiteStaticPoolLock`), as `syncPhisSiteStaticPool` does.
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
  const hashes = new Map(entries.map((entry) => [entry.path, entry.sha256]));
  for (const relative of missing) {
    await placeSiteStaticPoolFile(path.join(release.staticDirectory, relative), path.join(filesRoot, relative), hashes.get(relative)!, relative);
  }
  // The manifest last: the pool never names a release whose files are not all there. No prune runs
  // meanwhile (the lock), and files an addition cut short left are named by no manifest and pruned.
  await writeFileAtomic(
    path.join(input.pool, MANIFESTS, `${release.releaseId}.json`),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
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
 * included. The caller holds the pool's lock (`withSiteStaticPoolLock`).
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
 * The instance paths of a Site on this host that exist: each configured one, and the numbered ones beside
 * it (`<instance path>@<n>`, `phis site config systemd --instances`), with their numbers. A path that does
 * not exist runs nothing.
 */
export async function findSiteInstanceLinks(instancePaths: readonly string[]): Promise<Array<{ path: string; number: number | null }>> {
  const found = new Map<string, number | null>();
  for (const instancePath of instancePaths) {
    const resolved = path.resolve(instancePath);
    if (await exists(resolved)) found.set(resolved, null);
    const parent = path.dirname(resolved);
    if (!(await exists(parent))) continue;
    const numbered = new RegExp(`^${path.basename(resolved).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}@([1-9]\\d*)$`, "u");
    for (const name of await readdir(parent)) {
      const match = numbered.exec(name);
      if (match) found.set(path.join(parent, name), Number(match[1]));
    }
  }
  return [...found].map(([link, number]) => ({ path: link, number })).sort((left, right) => (left.path < right.path ? -1 : 1));
}

export type PhiSiteRunningRelease = { releaseId: string; directory: string; instancePaths: string[] };

/**
 * The releases a Site's instances run on this host -- the directories the instance paths (and the
 * numbered ones beside them) lead to -- with the paths that run each.
 *
 * An instance path that leads nowhere, or to a directory without a readable release, is an error that
 * names it and what to do, never a bare ENOENT: `phis update` asks this before it builds
 * (`assertSiteInstanceLinks`), so a broken link stops it before the build rather than after.
 */
export async function readSiteRunningReleaseDirectories(instancePaths: readonly string[]): Promise<PhiSiteRunningRelease[]> {
  const releases = new Map<string, PhiSiteRunningRelease>();
  for (const link of await findSiteInstanceLinks(instancePaths)) {
    let release: Awaited<ReturnType<typeof readRelease>>;
    try {
      release = await readRelease(link.path);
    } catch (error) {
      const target = await readlink(link.path).catch(() => null);
      const leadsTo = target === null ? "" : ` (a link to ${target})`;
      const reason = (error as NodeJS.ErrnoException).code === "ENOENT"
        ? (await stat(link.path).then(() => "holds no release.json", () => "leads nowhere"))
        : `holds no readable release: ${(error as Error).message}`;
      throw new Error(
        `The instance path ${link.path}${leadsTo} ${reason}. Point it at a release under <source>/.phis/releases `
          + `(ln -sfn <release> ${link.path}), or remove it if no instance runs from it.`,
      );
    }
    const entry = releases.get(release.releaseId) ?? { releaseId: release.releaseId, directory: release.directory, instancePaths: [] };
    entry.instancePaths.push(link.path);
    releases.set(release.releaseId, entry);
  }
  return [...releases.values()].sort((left, right) => (left.releaseId < right.releaseId ? -1 : 1));
}

/** The ids of the releases a Site's instances run on this host (`readSiteRunningReleaseDirectories`). */
export async function readSiteRunningReleases(instancePaths: readonly string[]): Promise<string[]> {
  return (await readSiteRunningReleaseDirectories(instancePaths)).map((release) => release.releaseId);
}
