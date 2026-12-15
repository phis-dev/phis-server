import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveSiteLocalInstances, type SiteDeploymentRecord } from "../lib/site-deployment-config.ts";
import {
  checkPhisSiteStaticPoolBeforeBuild,
  ensurePhisSiteServerActionsKey,
  findPhisSiteInstancePortClash,
  findPhisSiteStaticPoolGaps,
  listPhisOtherSitesPorts,
  PHIS_SITE_SERVER_ACTIONS_KEY_FILE,
  rotatePhisSiteServerActionsKey,
  runPhisSiteDrainCommand,
  runPhisSiteStaticCommand,
} from "./site-instances.mts";

describe("the Site's Server Actions key", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "phis-actions-key-"));
    mkdirSync(path.join(root, "config"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("is made once, 0600, and every later build reads the same", () => {
    const first = ensurePhisSiteServerActionsKey(root);
    expect(first.created).toBe(true);
    expect(first.file).toBe(path.join(root, PHIS_SITE_SERVER_ACTIONS_KEY_FILE));
    expect(Buffer.from(first.key, "base64")).toHaveLength(32);
    if (process.platform !== "win32") expect(statSync(first.file).mode & 0o777).toBe(0o600);
    // No newline: the file is the key.
    expect(readFileSync(first.file, "utf8")).toBe(first.key);

    const second = ensurePhisSiteServerActionsKey(root);
    expect(second).toEqual({ ...first, created: false });
  });

  it("refuses a file that holds no key rather than build with it", () => {
    writeFileSync(path.join(root, PHIS_SITE_SERVER_ACTIONS_KEY_FILE), "not a key");
    expect(() => ensurePhisSiteServerActionsKey(root)).toThrow(/32 bytes in base64/u);
  });

  it("is rotated to a new key, 0600, never printed, for the next full rollout", () => {
    const first = ensurePhisSiteServerActionsKey(root);
    const printed: unknown[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...line: unknown[]) => { printed.push(line.join(" ")); });
    try {
      rotatePhisSiteServerActionsKey({ siteKey: "acme", settings: undefined, sourcePath: root, json: false, printJson: () => undefined });
    } finally {
      log.mockRestore();
    }
    const second = ensurePhisSiteServerActionsKey(root);
    expect(second.created).toBe(false);
    expect(second.key).not.toBe(first.key);
    expect(Buffer.from(second.key, "base64")).toHaveLength(32);
    if (process.platform !== "win32") {
      expect(statSync(second.file).mode & 0o777).toBe(0o600);
      expect(statSync(second.file).uid).toBe(statSync(first.file).uid);
    }
    const output = printed.join("\n");
    expect(output).not.toContain(second.key);
    expect(output).not.toContain(first.key);
    expect(output).toMatch(/next full rollout/u);
    // Nothing left beside it.
    expect(readFileSync(second.file, "utf8")).toBe(second.key);

    const json: unknown[] = [];
    rotatePhisSiteServerActionsKey({ siteKey: "acme", settings: undefined, sourcePath: root, json: true, printJson: (value) => json.push(value) });
    expect(json).toEqual([{ ok: true, action: "site.actions-key.rotate", site: "acme", file: second.file }]);
    expect(JSON.stringify(json)).not.toContain(ensurePhisSiteServerActionsKey(root).key);
  });

  it("is not rotated where there is none yet, or where the file holds no key", () => {
    const rotate = () => rotatePhisSiteServerActionsKey({ siteKey: "acme", settings: undefined, sourcePath: root, json: true, printJson: () => undefined });
    expect(rotate).toThrow(/no Server Actions key yet, which phis update makes/u);
    writeFileSync(path.join(root, PHIS_SITE_SERVER_ACTIONS_KEY_FILE), "not a key");
    expect(rotate).toThrow(/32 bytes in base64/u);
    // From the configuration alone: the source path under sites.sourcePathRoot.
    expect(() => rotatePhisSiteServerActionsKey({
      siteKey: "other", settings: { sourcePathRoot: root }, sourcePath: undefined, json: true, printJson: () => undefined,
    })).toThrow(new RegExp(`${path.join(root, "other", PHIS_SITE_SERVER_ACTIONS_KEY_FILE).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} does not exist`, "u"));
  });
});

describe("phis site drain", () => {
  const output = () => undefined;

  it("needs the instance's runtime directory, which only its unit makes", () => {
    expect(() => runPhisSiteDrainCommand({ drain: true, siteKey: "no-such-site-here", instance: "2", json: true, printJson: output }))
      .toThrow(/\/run\/phis-site-no-such-site-here@2 does not exist/u);
  });

  it("leaves the file the readiness reads, and takes it away again", () => {
    const runRoot = mkdtempSync(path.join(os.tmpdir(), "phis-run-"));
    try {
      mkdirSync(path.join(runRoot, "phis-site-acme@2"));
      const printed: unknown[] = [];
      const run = (drain: boolean) =>
        runPhisSiteDrainCommand({ drain, siteKey: "acme", instance: "2", json: true, printJson: (value) => printed.push(value), runRoot });
      run(true);
      run(true);
      expect(existsSync(path.join(runRoot, "phis-site-acme@2/drain"))).toBe(true);
      run(false);
      expect(existsSync(path.join(runRoot, "phis-site-acme@2/drain"))).toBe(false);
      expect(printed).toEqual([
        { ok: true, action: "site.drain", site: "acme", instance: 2, file: path.join(runRoot, "phis-site-acme@2/drain"), changed: true },
        expect.objectContaining({ action: "site.drain", changed: false }),
        expect.objectContaining({ action: "site.undrain", changed: true }),
      ]);
    } finally {
      rmSync(runRoot, { recursive: true, force: true });
    }
  });

  it("reads --instance as a number from 1 and a site key as one", () => {
    for (const instance of ["0", "17", "1.5", "two", " 2x"]) {
      expect(() => runPhisSiteDrainCommand({ drain: true, siteKey: "acme", instance, json: true, printJson: output }))
        .toThrow(/--instance takes an instance number/u);
    }
    expect(() => runPhisSiteDrainCommand({ drain: true, siteKey: "../etc", instance: undefined, json: true, printJson: output }))
      .toThrow(/Not a site key/u);
  });
});

/** A host laid out in a temp directory: Sites' sources, their releases and the instance links. */
describe("a Site's static pool and instances on this host, from the configuration alone", () => {
  let root: string;
  let settings: { sourcePathRoot: string; instancePathRoot: string; basePort: number };
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "phis-site-host-"));
    settings = { sourcePathRoot: path.join(root, "sites"), instancePathRoot: path.join(root, "instances"), basePort: 53000 };
    mkdirSync(settings.instancePathRoot);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function release(siteKey: string, releaseId: string) {
    const directory = path.join(settings.sourcePathRoot, siteKey, ".phis/releases", releaseId);
    mkdirSync(path.join(directory, ".next/static/chunks"), { recursive: true });
    writeFileSync(path.join(directory, ".next/static/chunks", `${releaseId}.js`), releaseId);
    writeFileSync(path.join(directory, "release.json"), JSON.stringify({ releaseId, buildId: `b-${releaseId}`, appDirectory: "" }));
    return directory;
  }
  const output = () => undefined;

  it("syncs, without --release, the releases the instance links lead to now, and lists them", async () => {
    // A release outside the Site's releases: the link's target counts, not a directory named after its id.
    const moved = path.join(root, "moved");
    mkdirSync(moved);
    const outside = release("elsewhere", "2026-12-10-outside");
    symlinkSync(outside, path.join(moved, "2026-12-10-outside"));
    symlinkSync(path.join(moved, "2026-12-10-outside"), path.join(settings.instancePathRoot, "acme@1"));
    symlinkSync(release("acme", "2026-12-11-inside"), path.join(settings.instancePathRoot, "acme@2"));

    const printed: unknown[] = [];
    await runPhisSiteStaticCommand({
      action: "sync", siteKey: "acme", settings, releases: [], sourcePath: undefined, json: true, printJson: (value) => printed.push(value),
    });
    expect(printed[0]).toMatchObject({
      action: "site.static.sync",
      site: "acme",
      pool: path.join(settings.sourcePathRoot, "acme/static-pool"),
      added: [expect.objectContaining({ releaseId: "2026-12-10-outside" }), expect.objectContaining({ releaseId: "2026-12-11-inside" })],
      running: ["2026-12-10-outside", "2026-12-11-inside"],
    });
    expect(existsSync(path.join(settings.sourcePathRoot, "acme/static-pool/_next/static/chunks/2026-12-10-outside.js"))).toBe(true);
    expect(await findPhisSiteStaticPoolGaps({ key: "acme" }, settings)).toEqual({
      pool: path.join(settings.sourcePathRoot, "acme/static-pool"),
      missing: [],
    });

    await runPhisSiteStaticCommand({
      action: "list", siteKey: "acme", settings, releases: [], sourcePath: undefined, json: true, printJson: (value) => printed.push(value),
    });
    expect(printed[1]).toMatchObject({ action: "site.static.list", releases: [{ releaseId: "2026-12-11-inside", running: true }, { releaseId: "2026-12-10-outside", running: true }] });
    await expect(runPhisSiteStaticCommand({
      action: "sync", siteKey: "../x", settings, releases: [], sourcePath: undefined, json: true, printJson: output,
    })).rejects.toThrow(/Not a site key/u);
  });

  it("names a running release the pool does not hold, for the web server snippets' warning", async () => {
    symlinkSync(release("acme", "2026-12-12-unpooled"), path.join(settings.instancePathRoot, "acme"));
    expect((await findPhisSiteStaticPoolGaps({ key: "acme" }, settings)).missing).toEqual(["2026-12-12-unpooled"]);
    // Nothing running here: nothing to warn of.
    expect((await findPhisSiteStaticPoolGaps({ key: "idle" }, settings)).missing).toEqual([]);
  });

  it("stops phis update before its build at a broken instance link", async () => {
    await checkPhisSiteStaticPoolBeforeBuild({ key: "acme" }, settings);
    symlinkSync(path.join(root, "no-such-release"), path.join(settings.instancePathRoot, "acme@3"));
    await expect(checkPhisSiteStaticPoolBeforeBuild({ key: "acme" }, settings)).rejects.toThrow(/acme@3 .* leads nowhere/u);
    await expect(checkPhisSiteStaticPoolBeforeBuild({ key: "other" }, { ...settings, staticPoolReleases: 0 }))
      .rejects.toThrow(/sites\.staticPoolReleases/u);
  });

  it("refuses an instance port another Site's instance, numbered or not, or Core listens on", async () => {
    const site: SiteDeploymentRecord = { id: 1, key: "acme", name: "ACME", hostname: "acme.test" };
    const shop: SiteDeploymentRecord = { id: 201, key: "shop", name: "Shop", hostname: "shop.test" };
    const blog: SiteDeploymentRecord = { id: 2, key: "blog", name: "Blog", hostname: "blog.test" };
    // blog runs two numbered instances here: 53002 and 53102.
    symlinkSync(release("blog", "r1"), path.join(settings.instancePathRoot, "blog@1"));
    symlinkSync(release("blog", "r1"), path.join(settings.instancePathRoot, "blog@2"));
    const taken = await listPhisOtherSitesPorts(site, [site, shop, blog], settings);
    expect(taken).toEqual(expect.arrayContaining([
      { port: 53201, owner: "Site shop" },
      { port: 53002, owner: "Site blog" },
      { port: 53102, owner: "instance 2 of Site blog" },
    ]));
    expect(taken.some((entry) => entry.owner.includes("acme"))).toBe(false);

    const three = resolveSiteLocalInstances(site, settings, 3);
    expect(findPhisSiteInstancePortClash(site, three, taken)).toBe("Instance 3 of acme would listen on 53201, the port of Site shop.");
    expect(findPhisSiteInstancePortClash(site, resolveSiteLocalInstances(site, settings, 2), taken)).toBeNull();

    // blog's own numbered instances collide with a Site whose port is one of theirs.
    const other: SiteDeploymentRecord = { id: 102, key: "late", name: "Late", hostname: "late.test" };
    const lateTaken = await listPhisOtherSitesPorts(other, [site, blog, other], settings);
    expect(findPhisSiteInstancePortClash(other, resolveSiteLocalInstances(other, settings, 1), lateTaken))
      .toBe("Instance 1 of late would listen on 53102, the port of instance 2 of Site blog.");

    // Core's port.
    expect(findPhisSiteInstancePortClash(site, three, [{ port: 53101, owner: "Core (/srv/phis/stages/prod)" }]))
      .toBe("Instance 2 of acme would listen on 53101, the port of Core (/srv/phis/stages/prod).");
  });
});
