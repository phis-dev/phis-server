import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getPhisConfigSync, resetPhisConfigCache } from "./config";
import { PHIS_ROOT_ENV } from "./config-core";

describe("getPhisConfigSync", () => {
  let root: string;
  let previousRoot: string | undefined;

  beforeEach(() => {
    previousRoot = process.env[PHIS_ROOT_ENV];
    root = mkdtempSync(path.join(os.tmpdir(), "phis-config-"));
    mkdirSync(path.join(root, "config"));
    process.env[PHIS_ROOT_ENV] = root;
    resetPhisConfigCache();
  });

  afterEach(() => {
    if (previousRoot === undefined) delete process.env[PHIS_ROOT_ENV];
    else process.env[PHIS_ROOT_ENV] = previousRoot;
    rmSync(root, { recursive: true, force: true });
    resetPhisConfigCache();
  });

  const runtimePath = () => path.join(root, "config", "phis-runtime.json");

  it("reads a changed runtime file at the next access, without a restart", () => {
    writeFileSync(runtimePath(), JSON.stringify({ sites: { overrides: { acme: { sourceLocale: "de-CH" } } } }));
    expect(getPhisConfigSync().sites?.overrides?.acme?.sourceLocale).toBe("de-CH");

    // A different size, as a CLI rewrite produces; the mtime alone may not move within one tick.
    writeFileSync(runtimePath(), JSON.stringify({ sites: { overrides: { acme: { sourceLocale: "fr-CH" } } }, extra: 1 }));
    expect(getPhisConfigSync().sites?.overrides?.acme?.sourceLocale).toBe("fr-CH");
  });

  it("returns the cached object while neither file changed", () => {
    writeFileSync(runtimePath(), "{}");
    expect(getPhisConfigSync()).toBe(getPhisConfigSync());
  });

  it("notices a file appearing and disappearing", () => {
    expect(getPhisConfigSync().sites?.overrides).toBeUndefined();
    writeFileSync(runtimePath(), JSON.stringify({ sites: { overrides: { acme: { sourceLocale: "de-CH" } } } }));
    expect(getPhisConfigSync().sites?.overrides?.acme?.sourceLocale).toBe("de-CH");
    rmSync(runtimePath());
    expect(getPhisConfigSync().sites?.overrides).toBeUndefined();
  });
});
