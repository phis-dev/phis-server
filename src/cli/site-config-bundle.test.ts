import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writePhisSiteConfigBundle } from "./site-config-bundle.mts";

const files = [{ name: "acme.json", target: "/etc/phis/sites/acme.json", content: "{}\n" }];

describe("writePhisSiteConfigBundle", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "phis-bundle-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("writes into a new directory and into an empty one of the caller's", () => {
    writePhisSiteConfigBundle(path.join(root, "new", "acme"), files);
    expect(readdirSync(path.join(root, "new", "acme")).sort()).toEqual(["acme.json", "install.sh"]);
    mkdirSync(path.join(root, "empty"), { mode: 0o700 });
    writePhisSiteConfigBundle(path.join(root, "empty"), files);
    expect(readdirSync(path.join(root, "empty"))).toContain("install.sh");
  });

  it("refuses a directory another account can write", () => {
    const target = path.join(root, "open");
    mkdirSync(target);
    chmodSync(target, 0o777);
    expect(() => writePhisSiteConfigBundle(target, files)).toThrow("can be written by other accounts");
    expect(readdirSync(target)).toEqual([]);
  });

  it("refuses a directory the caller does not own", () => {
    const target = path.join(root, "theirs");
    mkdirSync(target, { mode: 0o700 });
    const uid = process.getuid!();
    vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    expect(() => writePhisSiteConfigBundle(target, files)).toThrow("not to you");
    expect(readdirSync(target)).toEqual([]);
  });

  it("refuses a link to a directory", () => {
    mkdirSync(path.join(root, "real"), { mode: 0o700 });
    symlinkSync(path.join(root, "real"), path.join(root, "link"));
    expect(() => writePhisSiteConfigBundle(path.join(root, "link"), files)).toThrow("is not a directory");
    expect(readdirSync(path.join(root, "real"))).toEqual([]);
  });
});
