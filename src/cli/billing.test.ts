import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { PhisAddonInstallationFlag } from "@phis/contracts/addon";

const installed = vi.hoisted(() => ({ addons: [] as { addonId: string; flags: number; manifest: Record<string, unknown> }[] }));
vi.mock("./addons.mts", () => ({
  readAddonDesiredState: () => ({ formatVersion: 1, addons: installed.addons }),
  loadInstalledAddonRuntime: vi.fn(),
}));

import { runPhisBillingCommand } from "./billing.mts";

const pool = { query: async () => ({ rows: [{ id: 1, key: "demo", time_zone: "UTC" }] }) } as unknown as Pool;
const add = (sources: string) => runPhisBillingCommand("/unused", pool, ["series", "add"], new Map(Object.entries({
  site: "demo", key: "invoice", label: "Invoices", template: "A-{xxx}", reset: "never", kinds: "invoice", sources,
})));

describe("phis billing series add", () => {
  it("says what a source it refuses lacks", async () => {
    installed.addons = [
      { addonId: "@test/off", flags: 0, manifest: { billing: { issues: ["invoice"] } } },
      { addonId: "@test/mute", flags: PhisAddonInstallationFlag.Enabled, manifest: {} },
    ];
    await expect(add("@test/absent")).rejects.toThrow("is not an installed Add-on");
    await expect(add("@test/mute")).rejects.toThrow("does not declare billing.issues");
    await expect(add("@test/off")).rejects.toThrow("installed but not enabled (phis addon enable --addon @test/off)");
  });
});
