import { describe, expect, it, vi } from "vitest";

const resolve = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: () => ({}) }));
vi.mock("@/lib/addons/secrets-capability", () => ({ buildPhisInstalledAddonSecretsCapability: () => ({}) }));
vi.mock("@/lib/addons/settings-capability", () => ({ buildPhisAddonSettingsCapability: () => ({}) }));
vi.mock("@/lib/addons/services", () => ({
  listPhisServiceProviders: () => [
    { providerKey: "good", enabled: true, interfaceCurrent: true },
    { providerKey: "partial", enabled: true, interfaceCurrent: true },
    { providerKey: "stale", enabled: true, interfaceCurrent: false },
  ],
  resolvePhisServiceProvider: resolve,
}));

import { resolvePhisSiteServiceAdapters } from "./service-adapters";

const site = { id: 1, key: "site" };

describe("the adapters of a service kind for a Site", () => {
  it("offers the complete ones and answers the rest with why", async () => {
    resolve.mockImplementation(async (_kind: string, key: string) => ({
      addonId: `@x/${key}`,
      factory: () => (key === "good" ? { probe: () => {}, take: () => {} } : { probe: () => {} }),
    }));

    const result = await resolvePhisSiteServiceAdapters<{ probe(): void; take(): void }>("kind", site, {
      methods: ["probe", "take"],
      label: "an adapter",
    });

    expect(result.targets.map((target) => target.providerId)).toEqual(["@x/good"]);
    expect(result.unavailable.map((entry) => entry.providerKey)).toEqual(["partial"]);
    expect(String(result.unavailable[0]!.error)).toContain("@x/partial built something that is not an adapter.");
  });
});
