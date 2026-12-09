import { describe, expect, it } from "vitest";

import { PHIS_CORE_CAPABILITIES } from "@phis/contracts/addon";

import { validatePhisAddonManifest } from "./manifest.ts";

/** That an Add-on delivers products it does not supply (`entitlements.delivers`), as its manifest says it. */

function manifest(entitlements: unknown, required: string[] = [PHIS_CORE_CAPABILITIES.entitlements]) {
  return {
    manifestVersion: 1, name: "Test Add-on", addonId: "@acme/licenses", packageName: "@acme/licenses", packageVersion: "1.0.0", serverAbi: "^1",
    capabilities: [], serviceProviders: [], requiredCoreCapabilities: required, apiRoutes: [], hooks: [], jobs: [], schema: null, migrationVersion: 0,
    ...(entitlements === undefined ? {} : { entitlements }),
  };
}
const issuesOf = (entitlements: unknown, required?: string[]) => validatePhisAddonManifest(manifest(entitlements, required)).issues;

describe("entitlements in a manifest", () => {
  it("admits a declaration that it delivers, with the line the operator reads, through entitlements:v1", () => {
    expect(issuesOf(undefined)).toEqual([]);
    expect(issuesOf({})).toEqual([]);
    expect(issuesOf({ delivers: { reason: "Issues licence keys" } })).toEqual([]);
  });

  it("refuses it without entitlements:v1, without a one-line reason, and keys it does not know", () => {
    expect(issuesOf({ delivers: { reason: "Issues licence keys" } }, []).join()).toMatch(/without requiring/u);
    for (const delivers of [{}, { reason: "" }, { reason: "  " }, { reason: "x".repeat(301) }, { reason: "two\nlines" }, { reason: "Keys", suppliers: [] }, true]) {
      expect(issuesOf({ delivers }).join(), JSON.stringify(delivers)).toMatch(/entitlements.delivers must be/u);
    }
    expect(issuesOf({ deliversFor: ["@acme/products"] }).join()).toMatch(/entitlements.deliversFor is not part/u);
    expect(issuesOf("yes").join()).toMatch(/entitlements must be an object/u);
  });
});
