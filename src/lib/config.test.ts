import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => vi.fn());
vi.mock("./log", async (importOriginal) => ({ ...(await importOriginal<typeof import("./log")>()), logRuntimeEvent: logged }));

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

  it("keeps the last good configuration when a reload fails, and says so once per file state", () => {
    logged.mockClear();
    writeFileSync(runtimePath(), JSON.stringify({ sites: { overrides: { acme: { sourceLocale: "de-CH" } } } }));
    const good = getPhisConfigSync();

    writeFileSync(runtimePath(), "{ not json, and longer than before");
    expect(getPhisConfigSync()).toBe(good);
    expect(getPhisConfigSync()).toBe(good);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]![0]).toBe("error");

    // A new file state is tried again, and a good one replaces the kept configuration.
    writeFileSync(runtimePath(), JSON.stringify({ sites: { overrides: { acme: { sourceLocale: "fr-CH" } } }, extra: 2 }));
    expect(getPhisConfigSync().sites?.overrides?.acme?.sourceLocale).toBe("fr-CH");
  });

  it("still fails hard when the very first load fails", () => {
    writeFileSync(runtimePath(), "{ not json");
    expect(() => getPhisConfigSync()).toThrow();
  });
});
