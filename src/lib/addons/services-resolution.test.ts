import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({ entry: null as unknown, loads: 0 }));
vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({ "@unit/store": state.entry }),
  readPhisAddonServability: () => "ok",
  isPhisAddonRuntimeManifestCurrent: () => true,
}));
vi.mock("@/lib/addons/registry-state", () => ({ verifyPhisAddonRegistryState: async () => "ready" }));
vi.mock("@/lib/addons/core-services", () => ({ isPhisServiceInterfaceCurrent: () => true }));

import { resolvePhisServiceProvider } from "./services";

/** An installed entry whose artifact builds `factory`: the desired state is read into new entries on a change. */
function install(factory: () => void) {
  const manifest = {
    addonId: "@unit/store", requiredCoreCapabilities: [],
    serviceProviders: [{ serviceKind: "kind", providerKey: "key", factoryExport: "create", requiredCoreCapabilities: [] }],
  };
  state.entry = {
    flags: 1, manifest, manifestDigest: "same",
    load: async () => {
      state.loads += 1;
      return { phisAddon: { manifest, serviceFactories: { create: factory } } };
    },
  };
}

describe("a resolved service provider", () => {
  beforeEach(() => {
    state.loads = 0;
  });

  it("is held for its installed entry, and resolved anew for a rebuilt artifact of the same manifest", async () => {
    const first = () => {};
    const second = () => {};
    install(first);
    expect((await resolvePhisServiceProvider("kind", "key")).factory).toBe(first);
    expect((await resolvePhisServiceProvider("kind", "key")).factory).toBe(first);
    expect(state.loads).toBe(1);
    install(second);
    expect((await resolvePhisServiceProvider("kind", "key")).factory).toBe(second);
  });
});
