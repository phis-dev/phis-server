import { describe, expect, it } from "vitest";

import { PHIS_CORE_CAPABILITIES } from "@phis/contracts/addon";

import { digestPhisAddonManifest, validatePhisAddonManifest } from "./manifest.ts";

/** What an Add-on reads of a person through users:v1, which Core holds every road to. */

function manifest(extra: Record<string, unknown> = {}, required: string[] = [PHIS_CORE_CAPABILITIES.users]) {
  return {
    manifestVersion: 1, name: "Test Add-on",
    addonId: "@acme/crm",
    packageName: "@acme/crm",
    packageVersion: "1.0.0",
    serverAbi: "^1",
    capabilities: [],
    serviceProviders: [],
    requiredCoreCapabilities: required,
    apiRoutes: [],
    hooks: [],
    jobs: [],
    schema: null,
    migrationVersion: 0,
    ...extra,
  };
}

const issuesOf = (users: unknown, required?: string[]) =>
  validatePhisAddonManifest(manifest(users === undefined ? {} : { users }, required)).issues;

describe("users in a manifest", () => {
  it("admits the fields, a background part of them, and none in the background", () => {
    expect(issuesOf({ fields: ["name", "email", "phone", "address"], background: ["name", "address"] })).toEqual([]);
    expect(issuesOf({ fields: ["name"] })).toEqual([]);
    // The customer number is a field like the others, in the background too.
    expect(issuesOf({ fields: ["name", "customerNumber"], background: ["customerNumber"] })).toEqual([]);
    expect(issuesOf({ fields: ["name"], background: [] })).toEqual([]);
    expect(issuesOf(undefined, [])).toEqual([]);
  });

  it("is stated with users:v1 and only with it", () => {
    expect(issuesOf(undefined)).toEqual([`users must be stated with ${PHIS_CORE_CAPABILITIES.users}: the fields this Add-on reads of a person.`]);
    expect(issuesOf({ fields: ["name"] }, [])).toEqual([`users is stated without requiring ${PHIS_CORE_CAPABILITIES.users}.`]);
  });

  it("refuses a field the contract does not name, an empty or duplicate list, and a key it does not state", () => {
    expect(issuesOf({ fields: ["name", "birthday"] }).join("\n")).toMatch(/users\.fields\[1\] must be one of name, email, phone, address/u);
    expect(issuesOf({ fields: [] }).join("\n")).toMatch(/users\.fields must be a non-empty array/u);
    expect(issuesOf({ fields: "name" }).join("\n")).toMatch(/users\.fields must be a non-empty array/u);
    expect(issuesOf({}).join("\n")).toMatch(/users\.fields must be a non-empty array/u);
    expect(issuesOf({ fields: ["name", "name"] })).toContain('users.fields contains duplicate "name".');
    expect(issuesOf({ fields: ["name"], background: ["birthday"] }).join("\n")).toMatch(/users\.background\[0\] must be one of/u);
    expect(issuesOf({ fields: ["name"], background: "name" }).join("\n")).toMatch(/users\.background must be an array/u);
    expect(issuesOf({ fields: ["name"], audit: true }).join("\n")).toMatch(/users\.audit is not part of users/u);
    expect(issuesOf([])).toContain("users must be an object when it is stated at all.");
  });

  it("keeps the background a part of the fields", () => {
    expect(issuesOf({ fields: ["name"], background: ["name", "address"] }))
      .toEqual(["users.background names address, which users.fields does not list."]);
  });
});

describe("users.shared in a manifest", () => {
  const ladder = { levels: 9, levelDescriptions: { member: "Reads.", manager: "Verifies." }, sourceLocale: "en" };
  const sharedIssues = (users: unknown, extra: Record<string, unknown> = ladder) =>
    validatePhisAddonManifest(manifest({ users, ...extra })).issues;

  it("admits a level the ladder offers, with address among the fields", () => {
    expect(sharedIssues({ fields: ["address"], shared: { level: "manager" } })).toEqual([]);
  });

  it("refuses a level the ladder does not offer, a ladder without levels, no address and a malformed level", () => {
    expect(sharedIssues({ fields: ["address"], shared: { level: "editor" } }).join("\n")).toMatch(/users\.shared\.level editor is not a level/u);
    expect(sharedIssues({ fields: ["address"], shared: { level: "manager" } }, {}).join("\n")).toMatch(/users\.shared\.level manager is not a level/u);
    expect(sharedIssues({ fields: ["name"], shared: { level: "manager" } })).toContain("users.shared reads addresses; users.fields must list address.");
    expect(sharedIssues({ fields: ["address"], shared: { level: "boss" } }).join("\n")).toMatch(/users\.shared\.level must be one of/u);
    expect(sharedIssues({ fields: ["address"], shared: { level: "manager", extra: 1 } }).join("\n")).toMatch(/users\.shared must be an object stating only level/u);
  });
});

describe("requestContext in a manifest", () => {
  const issuesOfContext = (requestContext: unknown) => validatePhisAddonManifest(manifest({ requestContext }, [])).issues;

  it("admits the known fields, once each, or none", () => {
    expect(issuesOfContext(["ip", "userAgent", "platform", "languages"])).toEqual([]);
    expect(issuesOfContext([])).toEqual([]);
  });

  it("refuses an unknown field, a duplicate and a non-array", () => {
    expect(issuesOfContext(["ip", "cookie"])).toEqual(["requestContext[1] must be one of ip, userAgent, platform, languages."]);
    expect(issuesOfContext(["platform", "platform"])).toEqual(['requestContext contains duplicate "platform".']);
    expect(issuesOfContext("ip")).toEqual(["requestContext must be an array of ip, userAgent, platform, languages when it is stated at all."]);
  });

  it("changes the manifest digest", () => {
    const without = validatePhisAddonManifest(manifest({}, []));
    const withContext = validatePhisAddonManifest(manifest({ requestContext: ["userAgent"] }, []));
    expect(digestPhisAddonManifest(withContext.manifest!)).not.toBe(digestPhisAddonManifest(without.manifest!));
  });
});
