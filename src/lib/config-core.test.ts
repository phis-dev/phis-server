import { chmodSync, chownSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_CONFIG,
  readPhiNoticeResolvedRetentionDays,
  validatePhiConfig,
  writePhiRuntimeConfigSync,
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
