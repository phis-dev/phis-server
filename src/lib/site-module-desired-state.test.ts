import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSiteModuleDesiredState } from "./site-module-desired-state.mts";
import { readSiteModuleDesiredState as cliRead, writeSiteModuleDesiredState } from "../cli/modules.mts";

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "phis-module-state-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
describe("shared Module desired state reader", () => {
  it("preserves the CLI reader and writer, including a missing file as empty state", () => {
    expect(cliRead).toBe(readSiteModuleDesiredState);
    expect(cliRead(root)).toEqual({ formatVersion: 1, sites: {} });
    const state = { formatVersion: 1 as const, sites: { example: { modules: [{ packageName: "@acme/pictures", origin: "local" as const }] } } };
    writeSiteModuleDesiredState(root, state);
    expect(readSiteModuleDesiredState(root)).toEqual(state);
    writeSiteModuleDesiredState(root, { formatVersion: 1, sites: {} });
    expect(readSiteModuleDesiredState(root).sites).toEqual({});
  });
  it.each(["invalid json", JSON.stringify({ formatVersion: 2, sites: {} }), JSON.stringify({ formatVersion: 1, sites: { example: {} } })])("retains existing validation for %s", (body) => {
    mkdirSync(path.join(root, "config"));
    writeFileSync(path.join(root, "config/phis-modules.json"), body);
    expect(() => readSiteModuleDesiredState(root)).toThrow();
  });
});
