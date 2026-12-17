import { chmodSync, chownSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_CONFIG,
  describePhiSiteUserOverrideIssues,
  mergePhiConfigLayers,
  PHI_STAGE_CONFIG_FILE_MODES,
  readConfigFileSync,
  readMergedPhiConfigSync,
  readPhiNoticeResolvedRetentionDays,
  readPhiRuntimeMetricsRetentionDays,
  readPhiSiteHostConfigSync,
  validatePhiConfig,
  writePhiRuntimeConfigSync,
  writePhiStageConfigFileSync,
  type PhisConfig,
} from "./config-core";
import { resolveSiteStaticPoolReleases } from "./site-deployment-config";

describe("writePhiRuntimeConfigSync", () => {
  let root: string;
  let paths: { root: string; static: string; runtime: string };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "phis-config-core-"));
    paths = { root, static: path.join(root, "phis-config.json"), runtime: path.join(root, "phis-runtime.json") };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const modeOf = (file: string) => statSync(file).mode & 0o777;
  // Windows has no Unix modes, so a file there is not restricted to its owner and these cannot hold.
  const unixModes = process.platform !== "win32";

  it.runIf(unixModes)("creates the runtime file readable by its owner alone", () => {
    writePhiRuntimeConfigSync(paths, DEFAULT_CONFIG);
    expect(modeOf(paths.runtime)).toBe(0o600);
  });

  it.runIf(unixModes)("leaves a world-readable runtime file owner-only after the next write", () => {
    writeFileSync(paths.runtime, "{}\n");
    chmodSync(paths.runtime, 0o644);
    writePhiRuntimeConfigSync(paths, DEFAULT_CONFIG);
    expect(modeOf(paths.runtime)).toBe(0o600);
  });

  it.runIf(unixModes)("does not inherit the mode of a temp file an interrupted write left behind", () => {
    writeFileSync(`${paths.runtime}.tmp`, "{}\n");
    chmodSync(`${paths.runtime}.tmp`, 0o644);
    writePhiRuntimeConfigSync(paths, DEFAULT_CONFIG);
    expect(modeOf(paths.runtime)).toBe(0o600);
  });

  // Ownership can only be handed over by root, so these run only where the suite runs as root.
  const asRoot = process.getuid?.() === 0;
  const otherAccount = { uid: 65534, gid: 65534 };

  it.runIf(asRoot)("keeps the owner of the file it replaces when written as root", () => {
    writeFileSync(paths.runtime, "{}\n");
    chownSync(paths.runtime, otherAccount.uid, otherAccount.gid);
    writePhiRuntimeConfigSync(paths, DEFAULT_CONFIG);
    const stat = statSync(paths.runtime);
    expect({ uid: stat.uid, gid: stat.gid }).toEqual(otherAccount);
  });

  it.runIf(asRoot)("gives a new file the owner of config/ when written as root", () => {
    chownSync(root, otherAccount.uid, otherAccount.gid);
    writePhiRuntimeConfigSync(paths, DEFAULT_CONFIG);
    const stat = statSync(paths.runtime);
    expect({ uid: stat.uid, gid: stat.gid }).toEqual(otherAccount);
  });
});

describe("notices.resolvedRetentionDays", () => {
  it("is 180 days unless stated, and takes a whole number of days within its bounds", () => {
    expect(readPhiNoticeResolvedRetentionDays({})).toBe(180);
    expect(readPhiNoticeResolvedRetentionDays({ notices: {} })).toBe(180);
    expect(readPhiNoticeResolvedRetentionDays({ notices: { resolvedRetentionDays: 7 } })).toBe(7);
    expect(readPhiNoticeResolvedRetentionDays({ notices: { resolvedRetentionDays: 3650 } })).toBe(3650);
    expect(validatePhiConfig({ notices: { resolvedRetentionDays: 30 } })).toEqual([]);
  });

  it("refuses another type or a value out of bounds instead of reading the default", () => {
    for (const days of [6, 3651, 30.5, "30", null, -1]) {
      const config = { notices: { resolvedRetentionDays: days } } as unknown as PhisConfig;
      expect(() => readPhiNoticeResolvedRetentionDays(config)).toThrow(/integer from 7 to 3650/u);
      expect(validatePhiConfig(config).some((issue) => issue.startsWith("notices.resolvedRetentionDays"))).toBe(true);
    }
  });
});

describe("runtimeMetrics.retentionDays", () => {
  it("is 30 days unless stated, and takes a whole number of days within its bounds", () => {
    expect(readPhiRuntimeMetricsRetentionDays({})).toBe(30);
    expect(readPhiRuntimeMetricsRetentionDays({ runtimeMetrics: { retentionDays: 1 } })).toBe(1);
    expect(readPhiRuntimeMetricsRetentionDays({ runtimeMetrics: { retentionDays: 365 } })).toBe(365);
    expect(validatePhiConfig({ runtimeMetrics: { retentionDays: 14 } })).toEqual([]);
  });

  it("refuses another type or a value out of bounds instead of reading the default", () => {
    for (const days of [0, 366, 1.5, "30", null]) {
      const config = { runtimeMetrics: { retentionDays: days } } as unknown as PhisConfig;
      expect(() => readPhiRuntimeMetricsRetentionDays(config)).toThrow(/integer from 1 to 365/u);
      expect(validatePhiConfig(config).some((issue) => issue.startsWith("runtimeMetrics.retentionDays"))).toBe(true);
    }
  });
});

describe("sites.staticPoolReleases", () => {
  it("keeps 3 releases unless stated, and takes a whole number from 1 to 50", () => {
    expect(resolveSiteStaticPoolReleases({})).toBe(3);
    expect(resolveSiteStaticPoolReleases({ staticPoolReleases: 1 })).toBe(1);
    expect(resolveSiteStaticPoolReleases({ staticPoolReleases: 50 })).toBe(50);
    expect(validatePhiConfig({ sites: { staticPoolReleases: 5, staticPoolPathRoot: "/var/lib/phis/pools" } })).toEqual([]);
  });

  it("refuses another type or a value out of bounds instead of reading the default", () => {
    for (const releases of [0, 51, 2.5, "3", null, -1]) {
      const config = { sites: { staticPoolReleases: releases } } as unknown as PhisConfig;
      expect(() => resolveSiteStaticPoolReleases(config.sites)).toThrow(/integer from 1 to 50/u);
      expect(validatePhiConfig(config).some((issue) => issue.startsWith("sites.staticPoolReleases"))).toBe(true);
    }
    expect(validatePhiConfig({ sites: { staticPoolPathRoot: " " } })).toEqual(["sites.staticPoolPathRoot must be a non-empty string."]);
  });
});

describe("reading a configuration file (0.15, H3)", () => {
  let root: string;
  let paths: { root: string; static: string; runtime: string };
  // Root reads every file, and Windows has no Unix modes: an unreadable file cannot be made there.
  const unreadable = process.platform !== "win32" && process.getuid?.() !== 0;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "phis-config-read-"));
    paths = { root, static: path.join(root, "phis-config.json"), runtime: path.join(root, "phis-runtime.json") };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("takes a missing file as an empty configuration, and nothing else", () => {
    expect(readConfigFileSync(paths.runtime)).toEqual({});
    writeFileSync(paths.runtime, "{ not json");
    expect(() => readConfigFileSync(paths.runtime)).toThrow(/phis-runtime\.json is not valid JSON/u);
    expect(() => readConfigFileSync(root)).toThrow(/Cannot read .* as /u);
  });

  it.runIf(unreadable)("names the file and the account when it may not read it, instead of the defaults", () => {
    writeFileSync(paths.static, JSON.stringify({ sites: { sourcePathRoot: "/srv/elsewhere" } }));
    writeFileSync(paths.runtime, JSON.stringify({ sites: { overrides: { shop: { source: { path: "/opt/shop" } } } } }));
    chmodSync(paths.runtime, 0o000);
    expect(() => readConfigFileSync(paths.runtime)).toThrow(/Cannot read .*phis-runtime\.json as .* \(EACCES\)/u);
    expect(() => readMergedPhiConfigSync(paths)).toThrow(/EACCES/u);
  });

  it.runIf(unreadable)("lets a Site's host command go on without a runtime file this account may not read, and says so", () => {
    writeFileSync(paths.static, JSON.stringify({ sites: { sourcePathRoot: "/srv/elsewhere", overrides: { shop: { source: { path: "/opt/shop" } } } } }));
    writeFileSync(paths.runtime, JSON.stringify({ api: { internalToken: "operator" } }));
    chmodSync(paths.runtime, 0o000);
    const read = readPhiSiteHostConfigSync(paths);
    expect(read.runtimeRead).toBe(false);
    expect(read.config.sites?.sourcePathRoot).toBe("/srv/elsewhere");
    expect(read.config.sites?.overrides?.shop?.source?.path).toBe("/opt/shop");
    expect(read.config.api?.internalToken).toBeUndefined();
    // Any other failure of the runtime file still stops it.
    chmodSync(paths.runtime, 0o600);
    writeFileSync(paths.runtime, "{");
    expect(() => readPhiSiteHostConfigSync(paths)).toThrow(/not valid JSON/u);
  });

  it("refuses a Site with its own account whose paths lie in the runtime file", () => {
    writeFileSync(paths.static, JSON.stringify({ sites: { overrides: { blog: { user: "phis-blog" } } } }));
    writeFileSync(paths.runtime, JSON.stringify({
      sites: {
        overrides: {
          shop: { user: "phis-shop", instances: [{ host: "localhost", path: "/srv/x" }] },
          blog: { source: { host: "localhost", port: 3000, path: "/opt/blog" } },
          other: { source: { path: "/opt/o" } },
        },
      },
    }));
    expect(() => readPhiSiteHostConfigSync(paths)).toThrow(
      /sites\.overrides\.shop sets user, and its instances lie in phis-runtime\.json[\s\S]*sites\.overrides\.blog sets user, and its source/u,
    );
    const runtime = JSON.parse(String(readFileSync(paths.runtime))) as PhisConfig;
    const merged = mergePhiConfigLayers(JSON.parse(String(readFileSync(paths.static))) as PhisConfig, runtime);
    expect(describePhiSiteUserOverrideIssues(merged, runtime)).toHaveLength(2);
    // The same overrides in phis-config.json, which every account reads, are what such a Site uses.
    expect(describePhiSiteUserOverrideIssues(merged, {})).toEqual([]);
  });

  it("validates sites.overrides.<key>.user and .group", () => {
    expect(validatePhiConfig({ sites: { overrides: { shop: { user: "phis-shop", group: "www-data" } } } })).toEqual([]);
    expect(validatePhiConfig({ sites: { overrides: { shop: { user: "Phis Shop" } } } }))
      .toContainEqual(expect.stringMatching(/^sites\.overrides\.shop\.user must be a Linux account name/u));
    expect(validatePhiConfig({ sites: { overrides: { shop: { group: "root" } } } }))
      .toContainEqual(expect.stringMatching(/^sites\.overrides\.shop\.group must not be root/u));
  });
});

describe("the files of a stage's config/ (0.15, S4)", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "phis-stage-config-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.runIf(process.platform !== "win32")("writes each with its fixed mode, whatever the umask and the mode it had", () => {
    const previous = process.umask(0o000);
    try {
      for (const [name, mode] of Object.entries(PHI_STAGE_CONFIG_FILE_MODES)) {
        const file = path.join(root, "config", name);
        writePhiStageConfigFileSync(file, "{}\n");
        expect(statSync(file).mode & 0o7777).toBe(mode);
        chmodSync(file, 0o666);
        writePhiStageConfigFileSync(file, "{ }\n");
        expect(statSync(file).mode & 0o7777).toBe(mode);
        expect(String(readFileSync(file))).toBe("{ }\n");
      }
    } finally {
      process.umask(previous);
    }
    expect(PHI_STAGE_CONFIG_FILE_MODES["phis-runtime.json"]).toBe(0o600);
    expect(PHI_STAGE_CONFIG_FILE_MODES["phis-modules.json"]).toBe(0o644);
    expect(PHI_STAGE_CONFIG_FILE_MODES["phis-addons.json"]).toBe(0o640);
    expect(() => writePhiStageConfigFileSync(path.join(root, "config", "other.json"), "{}")).toThrow(/no stage configuration file/u);
  });
});
