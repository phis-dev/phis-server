import { describe, expect, it, vi } from "vitest";

import { isPhisAddonModuleHalfRunning } from "./addon-module-half.mts";

const readRunning = () => vi.fn(async () => [{ name: "@acme/shop" }]);

describe("an Add-on's Module half on a Site", () => {
  it("is looked up in the running releases whenever the Add-on declares Modules", async () => {
    const read = readRunning();
    expect(await isPhisAddonModuleHalfRunning({ declaredModules: [{}], modulePackage: "@acme/shop", readRunning: read })).toBe(true);
    expect(read).toHaveBeenCalledOnce();
    expect(await isPhisAddonModuleHalfRunning({ declaredModules: [{}], modulePackage: "@acme/other", readRunning: readRunning() })).toBe(false);
    expect(await isPhisAddonModuleHalfRunning({ declaredModules: [{}], modulePackage: "@acme/shop", readRunning: async () => null })).toBe(false);
  });

  it("asks nothing for an Add-on without Modules", async () => {
    const read = readRunning();
    expect(await isPhisAddonModuleHalfRunning({ declaredModules: [], modulePackage: "@acme/shop", readRunning: read })).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});
