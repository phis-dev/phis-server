import { describe, expect, it } from "vitest";

import { PHIS_CORE_CAPABILITIES } from "@phis/contracts/addon";
import { PhisAccessFieldBit } from "@phis/contracts/access-log";

import { selectPhisAccessLogReaders } from "./access-log-access.ts";

const reads = [PHIS_CORE_CAPABILITIES.accessLog];

describe("which Add-ons' grants count for recording", () => {
  const installed = [
    { addonId: "@a/stats", manifest: { requiredCoreCapabilities: reads, accessLog: { fields: ["ipPrefix", "userAgent"] } } },
    { addonId: "@b/off", manifest: { requiredCoreCapabilities: reads, accessLog: { fields: ["visitorKey"] } } },
    { addonId: "@c/classes", manifest: { requiredCoreCapabilities: reads, accessLog: {} } },
    { addonId: "@d/stopped-reading", manifest: { requiredCoreCapabilities: [], accessLog: { fields: ["ipPrefix"] } } },
    { addonId: "@e/no-statement", manifest: { requiredCoreCapabilities: reads } },
  ] as never;

  it("takes installed, running readers that state accessLog, with what each asks for", () => {
    const readers = selectPhisAccessLogReaders(installed, new Set(["@a/stats", "@c/classes", "@d/stopped-reading", "@e/no-statement"]));
    expect(readers).toEqual({
      addonIds: ["@a/stats", "@c/classes"],
      asked: [PhisAccessFieldBit.ipPrefix | PhisAccessFieldBit.userAgent, 0],
    });
  });

  it("leaves out an Add-on that is not running on the Site, whatever it holds", () => {
    expect(selectPhisAccessLogReaders(installed, new Set())).toEqual({ addonIds: [], asked: [] });
  });
});
