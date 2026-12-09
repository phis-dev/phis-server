import { describe, expect, it } from "vitest";

import { PHIS_CORE_CAPABILITIES, PhisAddonSecretFlag } from "@phis/contracts/addon";

import { validatePhisAddonManifest } from "./manifest.ts";

/** The secrets an Add-on reads and the payments it asks to observe, as its manifest says them. */

function manifest(extra: Record<string, unknown> = {}, required: string[] = []) {
  return {
    manifestVersion: 1, name: "Test Add-on", addonId: "@acme/github", packageName: "@acme/github", packageVersion: "1.0.0", serverAbi: "^1",
    capabilities: [], serviceProviders: [], requiredCoreCapabilities: required, apiRoutes: [], hooks: [], jobs: [], schema: null, migrationVersion: 0,
    ...extra,
  };
}
const issuesOf = (extra: Record<string, unknown>, required?: string[]) => validatePhisAddonManifest(manifest(extra, required)).issues;
const secret = (overrides: Record<string, unknown> = {}) =>
  ({ name: "webhook-secret", scope: "site", description: "The secret GitHub signs deliveries with.", flags: PhisAddonSecretFlag.Required, ...overrides });
const verifiedHook = (secretName: string) => ({ id: "push", method: "POST", path: "push", handler: "push", rateLimitClass: "hook", siteScoped: true, bodyLimitBytes: 65536, timeoutMs: 5000,
  verification: { scheme: "hmac-sha256", header: "x-hub-signature-256", secret: secretName, prefix: "sha256=" } });

describe("secrets in a manifest", () => {
  it("admits none, and named secrets per scope with a line each", () => {
    expect(issuesOf({})).toEqual([]);
    expect(issuesOf({ secrets: [] })).toEqual([]);
    expect(issuesOf({ secrets: [secret(), secret({ name: "app-private-key", scope: "addon", flags: 0 }), secret({ scope: "addon" })] })).toEqual([]);
  });

  it("refuses a name an operator could not set, an unknown scope, bit or key, no description, and a name twice in one scope", () => {
    for (const bad of [{ name: "Webhook Secret" }, { scope: "global" }, { flags: 2 }, { flags: true }, { description: "" }, { description: "a\nb" }, { required: true }]) {
      expect(issuesOf({ secrets: [secret(bad)] }).length, JSON.stringify(bad)).toBeGreaterThan(0);
    }
    expect(issuesOf({ secrets: [secret(), secret({ flags: 0 })] }).join()).toMatch(/secrets/u);
    expect(issuesOf({ secrets: "webhook-secret" }).join()).toMatch(/secrets must be an array/u);
  });

  it("has a verified hook name a declared Site secret, where the manifest states its secrets", () => {
    expect(issuesOf({ hooks: [verifiedHook("webhook-secret")], secrets: [secret()] })).toEqual([]);
    expect(issuesOf({ hooks: [verifiedHook("other")], secrets: [secret()] }).join()).toMatch(/does not declare with scope site/u);
    expect(issuesOf({ hooks: [verifiedHook("webhook-secret")], secrets: [secret({ scope: "addon" })] }).join()).toMatch(/does not declare with scope site/u);
    // A manifest from before the field: absent reads none, and the hook is refused at delivery instead.
    expect(issuesOf({ hooks: [verifiedHook("webhook-secret")] })).toEqual([]);
  });
});

describe("observing payments in a manifest", () => {
  const payments = [PHIS_CORE_CAPABILITIES.payments];
  it("admits a reason to observe with payments:v1, and nothing stated", () => {
    expect(issuesOf({ payments: { observe: { reason: "Pays each vendor its share." } } }, payments)).toEqual([]);
    expect(issuesOf({ payments: {} }, payments)).toEqual([]);
  });

  it("refuses observing without payments:v1, without a reason, and keys it does not know", () => {
    expect(issuesOf({ payments: { observe: { reason: "Pays each vendor its share." } } }).join()).toMatch(/without requiring/u);
    expect(issuesOf({ payments: { observe: {} } }, payments).join()).toMatch(/payments.observe/u);
    expect(issuesOf({ payments: { observe: { reason: "" } } }, payments).join()).toMatch(/payments.observe/u);
    expect(issuesOf({ payments: { observe: { reason: "x", scope: "all" } } }, payments).join()).toMatch(/payments.observe/u);
    expect(issuesOf({ payments: { refund: true } }, payments).join()).toMatch(/payments.refund/u);
    expect(issuesOf({ payments: true }, payments).join()).toMatch(/payments must be an object/u);
  });
});
