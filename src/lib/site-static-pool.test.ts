import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  addReleaseToSiteStaticPool,
  assertSiteStaticPoolWriter,
  placeSiteStaticPoolFile,
  pruneSiteStaticPool,
  readReleaseAppDirectory,
  readSiteRunningReleaseDirectories,
  readSiteRunningReleases,
  readSiteStaticPoolManifests,
  PHIS_STATIC_POOL_DIRECTORY_MODE,
  PHIS_STATIC_POOL_FILE_MODE,
  withSiteStaticPoolLock,
} from "./site-static-pool.mts";

/** The static pool of one Site: releases' build files side by side, and only what a kept release names. */
describe("a Site's static pool", () => {
  let root: string;
  let pool: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "phis-static-pool-"));
    pool = path.join(root, "sites/acme/static-pool");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** A release as `phis update` leaves it: release.json and `.next/static` beside server.js. */
  function release(releaseId: string, files: Record<string, string>, appDirectory = "") {
    const directory = path.join(root, "sites/acme/.phis/releases", releaseId);
    const staticRoot = path.join(directory, appDirectory, ".next/static");
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(staticRoot, name)), { recursive: true });
      writeFileSync(path.join(staticRoot, name), content);
    }
    writeFileSync(path.join(directory, "release.json"), JSON.stringify({ releaseId, buildId: `build-${releaseId}`, appDirectory }));
    return directory;
  }
  const pooled = (name: string) => path.join(pool, "_next/static", name);

  it("adds each release's files beside the others' and records what each brought", async () => {
    const first = release("2026-12-01T00-00-00-000Z-aaa", {
      "chunks/a1.js": "a1",
      "chunks/a1.js.br": "a1-br",
      "chunks/shared.js": "shared",
      "build-a/_buildManifest.js": "manifest-a",
    });
    const second = release("2026-12-02T00-00-00-000Z-bbb", {
      "chunks/b1.js": "b1",
      "chunks/shared.js": "shared",
      "build-b/_buildManifest.js": "manifest-b",
    }, "sites/acme");

    expect(await addReleaseToSiteStaticPool({ pool, release: first })).toMatchObject({ files: 4, copied: 4, buildId: "build-2026-12-01T00-00-00-000Z-aaa" });
    expect(await addReleaseToSiteStaticPool({ pool, release: second })).toMatchObject({ files: 3, copied: 2 });
    // Again: nothing to copy, the same manifest.
    expect(await addReleaseToSiteStaticPool({ pool, release: second })).toMatchObject({ files: 3, copied: 0 });

    for (const name of ["chunks/a1.js", "chunks/a1.js.br", "chunks/b1.js", "chunks/shared.js", "build-a/_buildManifest.js", "build-b/_buildManifest.js"]) {
      expect(existsSync(pooled(name)), name).toBe(true);
    }
    const manifests = await readSiteStaticPoolManifests(pool);
    expect(manifests.map((manifest) => manifest.releaseId)).toEqual(["2026-12-02T00-00-00-000Z-bbb", "2026-12-01T00-00-00-000Z-aaa"]);
    expect(manifests[0]!.files.map((file) => file.path)).toEqual(["build-b/_buildManifest.js", "chunks/b1.js", "chunks/shared.js"]);
    expect(manifests[0]!.files[1]).toEqual({ path: "chunks/b1.js", size: 2, sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) });
  });

  it("never replaces a file: another content under a hashed name is refused, another compression kept", async () => {
    await addReleaseToSiteStaticPool({ pool, release: release("r1", { "chunks/x.js": "x", "chunks/x.js.gz": "gz-one" }) });

    await expect(addReleaseToSiteStaticPool({ pool, release: release("r2", { "chunks/x.js": "other" }) }))
      .rejects.toThrow(/differs from the file of that name/u);
    expect(readFileSync(pooled("chunks/x.js"), "utf8")).toBe("x");

    // The same original compressed another way: the pool's copy serves this release too.
    await addReleaseToSiteStaticPool({ pool, release: release("r3", { "chunks/x.js": "x", "chunks/x.js.gz": "gz-two" }) });
    expect(readFileSync(pooled("chunks/x.js.gz"), "utf8")).toBe("gz-one");
  });

  it("keeps the newest releases and the running ones, and removes only what no kept release names", async () => {
    await addReleaseToSiteStaticPool({ pool, release: release("2026-12-01-r1", { "chunks/one.js": "1", "chunks/common.js": "c" }) });
    await addReleaseToSiteStaticPool({ pool, release: release("2026-12-02-r2", { "chunks/two.js": "2", "chunks/common.js": "c" }) });
    await addReleaseToSiteStaticPool({ pool, release: release("2026-12-03-r3", { "chunks/three.js": "3", "nested/deep/only.js": "o" }) });
    await addReleaseToSiteStaticPool({ pool, release: release("2026-12-04-r4", { "chunks/four.js": "4", "chunks/common.js": "c" }) });
    // A file nobody named, as an addition cut short leaves one.
    mkdirSync(path.dirname(pooled("chunks/stray.js")), { recursive: true });
    writeFileSync(pooled("chunks/stray.js"), "stray");

    const result = await pruneSiteStaticPool({ pool, keepNewest: 2, running: ["2026-12-01-r1"] });

    expect(result.kept).toEqual(["2026-12-04-r4", "2026-12-03-r3", "2026-12-01-r1"]);
    expect(result.removedReleases).toEqual(["2026-12-02-r2"]);
    expect(result.removedFiles).toBe(2);
    expect(existsSync(pooled("chunks/two.js"))).toBe(false);
    expect(existsSync(pooled("chunks/stray.js"))).toBe(false);
    // Shared with a kept release: stays.
    expect(existsSync(pooled("chunks/common.js"))).toBe(true);
    expect(existsSync(pooled("chunks/one.js"))).toBe(true);

    await pruneSiteStaticPool({ pool, keepNewest: 1, running: [] });
    expect(existsSync(pooled("nested/deep/only.js"))).toBe(false);
    // The directories the removals emptied go as well.
    expect(existsSync(path.join(pool, "_next/static/nested"))).toBe(false);
    expect((await readSiteStaticPoolManifests(pool)).map((manifest) => manifest.releaseId)).toEqual(["2026-12-04-r4"]);
    await expect(pruneSiteStaticPool({ pool, keepNewest: 0, running: [] })).rejects.toThrow(/at least one/u);
  });

  it("finds the releases the instance links on this host run, numbered ones included", async () => {
    const instances = path.join(root, "instances");
    mkdirSync(instances);
    symlinkSync(release("2026-12-05-old", { "a.js": "a" }), path.join(instances, "acme"));
    symlinkSync(release("2026-12-06-new", { "b.js": "b" }), path.join(instances, "acme@2"));
    symlinkSync(release("2026-12-06-new", { "b.js": "b" }), path.join(instances, "acme@1"));
    // Another Site whose key starts the same is not one of these.
    symlinkSync(release("2026-12-07-other", { "c.js": "c" }), path.join(instances, "acme-shop@1"));

    expect(await readSiteRunningReleases([path.join(instances, "acme")])).toEqual(["2026-12-05-old", "2026-12-06-new"]);
    expect(await readSiteRunningReleases([path.join(root, "nowhere/acme")])).toEqual([]);
  });

  it("takes the pool's flock while it works, which another holder of <pool>/.lock waits for", async () => {
    // What a rollout script's `flock -n <pool>/.lock` sees while phis works on the pool, and after.
    const tryLock = () => spawnSync("flock", ["--nonblock", path.join(pool, ".lock"), "true"]).status;
    const seen = await withSiteStaticPoolLock(pool, async () => tryLock());
    expect(seen).toBe(1);
    expect(tryLock()).toBe(0);
    // A failing work releases the lock as well.
    await expect(withSiteStaticPoolLock(pool, async () => { throw new Error("work failed"); })).rejects.toThrow(/work failed/u);
    expect(tryLock()).toBe(0);
  });

  it("waits for another holder of the lock before it works", async () => {
    mkdirSync(pool, { recursive: true });
    const other = spawn("flock", [path.join(pool, ".lock"), "/bin/sh", "-c", "echo held && sleep 0.4"], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((resolve) => other.stdout.once("data", () => resolve()));
    const exited = new Promise<number>((resolve) => other.once("exit", () => resolve(Date.now())));
    const started = await withSiteStaticPoolLock(pool, async () => Date.now());
    expect(started).toBeGreaterThanOrEqual(await exited - 50);
  });

  it("is written by the Site's account, never root", () => {
    expect(() => assertSiteStaticPoolWriter(pool, 0)).toThrow(/Not as root/u);
    expect(() => assertSiteStaticPoolWriter(pool, 1000)).not.toThrow();
  });

  it("accepts a file that appeared meanwhile only with the same bytes", async () => {
    const source = path.join(root, "source.js");
    writeFileSync(source, "same");
    const sha256 = createHash("sha256").update("same").digest("hex");
    mkdirSync(path.dirname(pooled("chunks/raced.js")), { recursive: true });

    writeFileSync(pooled("chunks/raced.js"), "same");
    await placeSiteStaticPoolFile(source, pooled("chunks/raced.js"), sha256, "chunks/raced.js");

    writeFileSync(pooled("chunks/other.js"), "different");
    await expect(placeSiteStaticPoolFile(source, pooled("chunks/other.js"), sha256, "chunks/other.js"))
      .rejects.toThrow(/appeared .* with other bytes/u);
    expect(readFileSync(pooled("chunks/other.js"), "utf8")).toBe("different");
  });

  it("reads appDirectory strictly: a relative path below the release, or nothing", async () => {
    expect(readReleaseAppDirectory("", "r.json")).toBe("");
    expect(readReleaseAppDirectory("sites/acme", "r.json")).toBe(path.join("sites", "acme"));
    for (const wrong of ["../outside", "sites/../..", "/abs", "C:\\abs", "sites//acme", "./acme", 3, null, undefined]) {
      expect(() => readReleaseAppDirectory(wrong, "r.json"), String(wrong)).toThrow(/appDirectory/u);
    }
    const directory = release("2026-12-08-escape", { "a.js": "a" });
    writeFileSync(path.join(directory, "release.json"), JSON.stringify({ releaseId: "2026-12-08-escape", buildId: "b", appDirectory: "../../.." }));
    await expect(addReleaseToSiteStaticPool({ pool, release: directory })).rejects.toThrow(/without "\.\."/u);
  });

  it("names an instance link that leads nowhere, or to no release, and what to do", async () => {
    const instances = path.join(root, "instances");
    mkdirSync(instances);
    symlinkSync(path.join(root, "sites/acme/.phis/releases/gone"), path.join(instances, "acme@2"));
    await expect(readSiteRunningReleases([path.join(instances, "acme")]))
      .rejects.toThrow(/acme@2 \(a link to .*gone\) leads nowhere\. Point it at a release/u);

    rmSync(path.join(instances, "acme@2"));
    mkdirSync(path.join(instances, "acme"));
    await expect(readSiteRunningReleases([path.join(instances, "acme")])).rejects.toThrow(/acme holds no release\.json/u);
  });

  it("gives the directories the instance links lead to, wherever they lie", async () => {
    const instances = path.join(root, "instances");
    mkdirSync(instances);
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    const directory = release("2026-12-09-moved", { "a.js": "a" });
    const moved = path.join(elsewhere, "2026-12-09-moved");
    symlinkSync(directory, moved);
    symlinkSync(moved, path.join(instances, "acme@1"));
    symlinkSync(directory, path.join(instances, "acme@2"));
    expect(await readSiteRunningReleaseDirectories([path.join(instances, "acme")])).toEqual([{
      releaseId: "2026-12-09-moved",
      directory,
      instancePaths: [path.join(instances, "acme@1"), path.join(instances, "acme@2")],
    }]);
  });

  /** Every entry below `directory` with its mode and group, the directory itself first. */
  function walkModes(directory: string): Array<{ path: string; directory: boolean; mode: number; gid: number }> {
    const info = statSync(directory);
    const found = [{ path: directory, directory: true, mode: info.mode & 0o7777, gid: info.gid }];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) found.push(...walkModes(full));
      else {
        const file = statSync(full);
        found.push({ path: full, directory: false, mode: file.mode & 0o7777, gid: file.gid });
      }
    }
    return found;
  }

  it.runIf(process.platform !== "win32")("sets its own modes, 2750 and 0640, whatever the umask and the release's modes", async () => {
    const directory = release("2026-12-10-modes", { "chunks/a.js": "a", "chunks/deep/b.css": "b" });
    chmodSync(path.join(directory, ".next/static/chunks/a.js"), 0o604);
    const previous = process.umask(0o077);
    try {
      await withSiteStaticPoolLock(pool, () => addReleaseToSiteStaticPool({ pool, release: directory }));
    } finally {
      process.umask(previous);
    }
    for (const entry of walkModes(pool)) {
      expect({ path: entry.path, mode: entry.mode })
        .toEqual({ path: entry.path, mode: entry.directory ? PHIS_STATIC_POOL_DIRECTORY_MODE : PHIS_STATIC_POOL_FILE_MODE });
    }
  });

  /*
   * The operator makes the pool's directory `<Site account>:www-data` 2750; the setgid bit hands the web
   * server's group to all below it -- also to directories made by an account outside that group, which a
   * chmod of theirs would strip of the bit. A group of the test's account stands in for www-data.
   */
  const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());
  it.runIf(process.platform !== "win32" && otherGroup !== undefined)("hands the pool directory's group to everything below it", async () => {
    mkdirSync(pool, { recursive: true });
    chownSync(pool, process.getuid!(), otherGroup!);
    chmodSync(pool, 0o2750);
    await withSiteStaticPoolLock(pool, () => addReleaseToSiteStaticPool({ pool, release: release("2026-12-11-group", { "chunks/c/d.js": "d" }) }));
    for (const entry of walkModes(pool)) {
      expect({ path: entry.path, gid: entry.gid, mode: entry.mode })
        .toEqual({ path: entry.path, gid: otherGroup, mode: entry.directory ? PHIS_STATIC_POOL_DIRECTORY_MODE : PHIS_STATIC_POOL_FILE_MODE });
    }
  });

  it("refuses a release id that would leave the pool", async () => {
    const directory = release("ok", { "a.js": "a" });
    writeFileSync(path.join(directory, "release.json"), JSON.stringify({ releaseId: "../escape", buildId: "b" }));
    await expect(addReleaseToSiteStaticPool({ pool, release: directory })).rejects.toThrow(/Not a release id/u);
  });
});
