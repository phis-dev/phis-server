import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensurePhisSiteServerActionsKey, PHIS_SITE_SERVER_ACTIONS_KEY_FILE, runPhisSiteDrainCommand } from "./site-instances.mts";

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
});

describe("phis site drain", () => {
  const output = () => undefined;

  it("needs the instance's runtime directory, which only its unit makes", () => {
    expect(() => runPhisSiteDrainCommand({ drain: true, siteKey: "no-such-site-here", instance: "2", json: true, printJson: output }))
      .toThrow(/\/run\/phis-site-no-such-site-here-2 does not exist/u);
  });

  it("leaves the file the readiness reads, and takes it away again", () => {
    const runRoot = mkdtempSync(path.join(os.tmpdir(), "phis-run-"));
    try {
      mkdirSync(path.join(runRoot, "phis-site-acme-2"));
      const printed: unknown[] = [];
      const run = (drain: boolean) =>
        runPhisSiteDrainCommand({ drain, siteKey: "acme", instance: "2", json: true, printJson: (value) => printed.push(value), runRoot });
      run(true);
      run(true);
      expect(existsSync(path.join(runRoot, "phis-site-acme-2/drain"))).toBe(true);
      run(false);
      expect(existsSync(path.join(runRoot, "phis-site-acme-2/drain"))).toBe(false);
      expect(printed).toEqual([
        { ok: true, action: "site.drain", site: "acme", instance: 2, file: path.join(runRoot, "phis-site-acme-2/drain"), changed: true },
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
