import { describe, expect, it } from "vitest";

import { PHIS_CORE_CAPABILITIES } from "@phis/contracts/addon";

import { describePhisAddonAccessLogAccess, readPhisAccessLogGrantFields } from "./access-log-access.ts";
import { validatePhisAddonManifest } from "./manifest.ts";

function manifest(extra: Record<string, unknown> = {}, required: string[] = [PHIS_CORE_CAPABILITIES.accessLog]) {
  return {
    manifestVersion: 1, name: "Test Add-on", addonId: "@acme/visits", packageName: "@acme/visits", packageVersion: "1.0.0",
    serverAbi: "^1", capabilities: [], serviceProviders: [], requiredCoreCapabilities: required, apiRoutes: [], hooks: [],
    jobs: [], schema: null, migrationVersion: 0, ...extra,
  };
}
const issuesOf = (accessLog: unknown, required?: string[]) =>
  validatePhisAddonManifest(manifest(accessLog === undefined ? {} : { accessLog }, required)).issues;

describe("accessLog in a manifest", () => {
  it("admits the optional fields, none, and an Add-on without the capability", () => {
    expect(issuesOf({ fields: ["ipPrefix", "visitorKey", "userAgent"] })).toEqual([]);
    expect(issuesOf({})).toEqual([]);
    expect(issuesOf({ fields: [] })).toEqual([]);
    expect(issuesOf(undefined, [])).toEqual([]);
  });

  it("is stated with access-log:v1 and only with it", () => {
    expect(issuesOf(undefined).join("\n")).toMatch(/accessLog must be stated with/u);
    expect(issuesOf({}, [])).toEqual([`accessLog is stated without requiring ${PHIS_CORE_CAPABILITIES.accessLog}.`]);
  });

  it("refuses an unknown field, a duplicate and an unknown key", () => {
    expect(issuesOf({ fields: ["ip"] }).join("\n")).toMatch(/accessLog\.fields\[0\] must be one of ipPrefix, visitorKey, userAgent/u);
    expect(issuesOf({ fields: ["ipPrefix", "ipPrefix"] })).toContain('accessLog.fields contains duplicate "ipPrefix".');
    expect(issuesOf({ fields: "ipPrefix" }).join("\n")).toMatch(/accessLog\.fields must be an array/u);
    expect(issuesOf({ extra: 1 }).join("\n")).toMatch(/accessLog\.extra is not part of accessLog/u);
  });
});

describe("access-log grants", () => {
  const addons = [{ addonId: "@acme/visits", manifest: { requiredCoreCapabilities: [PHIS_CORE_CAPABILITIES.accessLog], accessLog: { fields: ["ipPrefix", "visitorKey"] as ("ipPrefix" | "visitorKey")[] } } }];

  it("intersects the grant with what the manifest still asks and lists what awaits", () => {
    const [row] = describePhisAddonAccessLogAccess(addons, [{ addonId: "@acme/visits", fields: 1 | 4, grantedByUserId: null, grantedAt: "2026-12-17T00:00:00.000Z" }]);
    expect(row).toMatchObject({ holdsGrant: true, granted: ["ipPrefix", "userAgent"], effective: ["ipPrefix"], awaiting: ["visitorKey"] });
    expect(describePhisAddonAccessLogAccess(addons, [])[0]).toMatchObject({ holdsGrant: false, granted: [], effective: [] });
  });

  it("grants a part of what is asked, possibly none", () => {
    expect(readPhisAccessLogGrantFields(["ipPrefix"], [])).toEqual({ fields: [] });
    expect(readPhisAccessLogGrantFields(["ipPrefix"], ["ipPrefix"])).toEqual({ fields: ["ipPrefix"] });
    expect("error" in readPhisAccessLogGrantFields(["ipPrefix"], ["userAgent"])).toBe(true);
    expect("error" in readPhisAccessLogGrantFields(["ipPrefix"], undefined)).toBe(true);
  });
});
