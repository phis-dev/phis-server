import { describe, expect, it } from "vitest";

import { validatePhisAddonManifest } from "./manifest.ts";

/**
 * What an Add-on may declare about who may do what (0.12): duties on its ladder, an Area and `requires` on
 * every route and command, `requires`/`alsoAllowedBy`/`ownerDuty` on queries, a group writer and the kind of
 * its groups. Core runs the contract's reader (`validatePhisAddonManifestAccess`) as part of the manifest
 * check, so a manifest that fails it is refused at install and goes offline as `invalid_manifest` when it is
 * found in the installed state.
 */

const ADDON = "@acme/market";

function manifest(extra: Record<string, unknown> = {}) {
  return {
    manifestVersion: 1, name: "Test Add-on",
    addonId: ADDON,
    packageName: ADDON,
    packageVersion: "1.0.0",
    // Every level: the cases here ask for any of them.
    levels: 15,
    sourceLocale: "en",
    levelDescriptions: { member: "Read.", author: "Add.", editor: "Change.", manager: "Manage." },
    serverAbi: "^1",
    capabilities: [],
    serviceProviders: [],
    requiredCoreCapabilities: [],
    apiRoutes: [],
    hooks: [],
    jobs: [],
    schema: null,
    migrationVersion: 0,
    ...extra,
  };
}

function route(extra: Record<string, unknown>) {
  return { id: "thing", method: "GET", path: "thing", handler: "thing", siteScoped: true, ...extra };
}

const issues = (extra: Record<string, unknown>) => validatePhisAddonManifest(manifest(extra)).issues.join("\n");

describe("an Add-on's access declarations", () => {
  it("accepts a manifest that declares no duties and no routes", () => {
    expect(validatePhisAddonManifest(manifest()).issues).toEqual([]);
  });

  it("checks notices strictly: on its own ladder, with notices:v1 required, the words matching the parameters", () => {
    const topic = {
      name: "series-missing", severity: "warning", audience: { level: "manager" },
      subject: { text: "Invoices wait" }, lines: [{ text: "%1 wait.", parameters: ["waiting"] }],
      resolved: [{ text: "Fixed." }], parameters: [{ name: "waiting", type: "text" }],
    };
    const notices = { notices: [topic], requiredCoreCapabilities: ["@phis/server/notices:v1"] };
    expect(validatePhisAddonManifest(manifest(notices)).issues).toEqual([]);
    expect(issues({ notices: [topic] })).toMatch(/notices: requires @phis\/server\/notices:v1/u);
    expect(issues({ ...notices, levels: 1 | 4 })).toMatch(/does not offer manager/u);
    expect(issues({ ...notices, notices: [{ ...topic, audience: { ladder: "@other/addon", level: "member" } }] }))
      .toMatch(/an audience names no user, group or ladder/u);
    expect(issues({ ...notices, notices: [{ ...topic, audience: { duty: 2 } }] })).toMatch(/is not a duty bit/u);
    expect(issues({ ...notices, notices: [{ ...topic, lines: [{ text: "%1 wait." }] }] })).toMatch(/uses %1, which names no parameter/u);
  });

  it("refuses a manifest without a display name, or with an untrimmed one", () => {
    expect(issues({ name: undefined })).toMatch(/name: is required/u);
    expect(issues({ name: " Shop" })).toMatch(/name: must be trimmed/u);
  });

  it("has no ladder without levels: no duties and no condition on it, and a level only where it is offered", () => {
    const staff = route({ auth: "site-user", area: "intra", requires: [{ ladder: ADDON, minLevel: "editor" }] });
    expect(validatePhisAddonManifest(manifest({ levels: undefined, levelDescriptions: undefined })).issues).toEqual([]);
    expect(issues({ levels: undefined, apiRoutes: [staff] })).toMatch(/is not one this declaration may name/u);
    expect(issues({ levels: undefined, sourceLocale: "en", duties: [{ bit: 0, label: "A", description: "B" }] }))
      .toMatch(/duties: a ladder's duties need its levels/u);
    expect(issues({ levels: 1 | 8, apiRoutes: [staff] })).toMatch(/does not offer editor/u);
    expect(issues({ levels: 8 })).toMatch(/levels: must include Member/u);
  });

  it("describes exactly the offered levels, in the source language", () => {
    const member = { member: "Read.", manager: "Manage." };
    expect(issues({ levels: 1 | 8, levelDescriptions: member })).toBe("");
    expect(issues({ levels: 1 | 8 })).toMatch(/levelDescriptions\.author: the ladder does not offer author/u);
    expect(issues({ levelDescriptions: undefined })).toMatch(/levelDescriptions: required where the manifest declares levels/u);
    expect(issues({ levels: 1 | 8, levelDescriptions: { member: "Read." } })).toMatch(/levelDescriptions\.manager: must be a non-empty text/u);
    expect(issues({ levels: 1 | 8, levelDescriptions: { ...member, owner: "x" } })).toMatch(/unknown level "owner"/u);
    expect(issues({ levels: undefined, levelDescriptions: member })).toMatch(/levelDescriptions: a ladder's level descriptions need its levels/u);
    expect(issues({ sourceLocale: undefined })).toMatch(/sourceLocale: required where the manifest declares levels/u);
  });

  it("accepts duties with a source language, and refuses them without one, on a bit used twice, or above 4", () => {
    const duties = [{ bit: 0, label: "Admit vendors", description: "Creates a vendor's company group." }];
    expect(issues({ duties, sourceLocale: "en" })).toBe("");
    expect(issues({ duties, sourceLocale: undefined })).toMatch(/sourceLocale: required/u);
    expect(issues({ sourceLocale: "en", duties: [...duties, { bit: 0, label: "Other", description: "x" }] }))
      .toMatch(/bit 0 is already another duty's/u);
    expect(issues({ sourceLocale: "en", duties: [{ bit: 5, label: "Five", description: "x" }] }))
      .toMatch(/bit must be a whole number from 0 to 4/u);
  });

  it("refuses the vocabulary before ladders by name", () => {
    expect(issues({ roles: [{ name: "clerk", grantableBy: { siteAccess: "site-admin" } }] })).toMatch(/Add-on roles are gone/u);
    expect(issues({ apiRoutes: [route({ auth: "site-admin" })] })).toMatch(/auth "site-admin" is gone|auth is unsupported/u);
    expect(issues({ groupWriter: { allowedBy: { siteAccess: "site-admin" } } })).toMatch(/groupWriter.allowedBy is gone/u);
  });

  it("asks a site-user route for an Area, and a staff Area for requires", () => {
    expect(issues({ apiRoutes: [route({ auth: "site-user" })] })).toMatch(/area must name one of the Site's Areas/u);
    expect(issues({ apiRoutes: [route({ auth: "site-user", area: "intra" })] })).toMatch(/must state requires, at least Member/u);
    expect(issues({ apiRoutes: [route({ auth: "site-user", area: "intra", requires: [{ ladder: ADDON, minLevel: "member" }] })] })).toBe("");
    expect(issues({ apiRoutes: [route({ auth: "site-user", area: "app" })] })).toBe("");
  });

  it("refuses staff work behind a customer's door: a requirement in the App or Public", () => {
    expect(issues({ apiRoutes: [route({ auth: "site-user", area: "app", requires: [{ ladder: ADDON, minLevel: "editor" }] })] }))
      .toMatch(/asks for no level; staff work belongs in a staff Area/u);
  });

  it("resolves a condition against the Add-on's own ladder and declared duties only", () => {
    expect(issues({ apiRoutes: [route({ auth: "site-user", area: "intra", requires: [{ ladder: "@other/addon", minLevel: "member" }] })] }))
      .toMatch(/is not one this declaration may name/u);
    expect(issues({ apiRoutes: [route({ auth: "site-user", area: "intra", requires: [{ ladder: ADDON, duty: 0 }] })] }))
      .toMatch(/is not a duty bit/u);
  });

  it("asks an internal or operator route for neither an Area nor a level", () => {
    expect(issues({ apiRoutes: [route({ auth: "internal" })] })).toBe("");
    expect(issues({ apiRoutes: [route({ auth: "operator", siteScoped: false })] })).toBe("");
    expect(issues({ apiRoutes: [route({ auth: "operator", area: "admin" })] })).toMatch(/names no Area/u);
  });

  it("refuses an internal route that is not Site-scoped: a Site's key would act beyond its Site", () => {
    expect(issues({ apiRoutes: [route({ auth: "internal", siteScoped: false })] }))
      .toMatch(/apiRoutes\[0\]\.siteScoped must be true for internal/u);
  });

  it("accepts a group writer with requires, and refuses a Team among the declared groups", () => {
    expect(issues({ groupWriter: { requires: [{ ladder: ADDON, minLevel: "manager" }] } })).toBe("");
    expect(issues({ groups: [{ key: "vendors", name: "Vendors", kind: 2 }] })).toBe("");
    expect(issues({ groups: [{ key: "staff", name: "Staff", kind: 1 }] })).toMatch(/Company or Project only/u);
    expect(issues({ groups: [{ key: "vendors", name: "Vendors" }] })).toMatch(/kind must be a PhiSiteGroupKind/u);
  });
});
