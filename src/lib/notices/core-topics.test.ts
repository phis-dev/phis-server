import { describe, expect, it } from "vitest";

import { PHIS_NOTICE_AUDIENCE_ADMINS, readPhisAddonNotices } from "@phis/contracts/notices";

import { PHI_CORE_LADDERS, PHI_CORE_LADDER_LEVELS } from "@/lib/authorization";

import { PHI_CORE_NOTICE_TOPICS } from "./core-topics";

/**
 * Core's topics keep the rules an Add-on's are held to: read by the contract's reader, each against the
 * Core ladder it addresses, so `%n`, parameters, lengths and offered levels are checked the same way.
 */
describe("Core's notice topics", () => {
  it("pass the reader an Add-on's topics pass, on the Core ladder each addresses", () => {
    expect(PHI_CORE_NOTICE_TOPICS.length).toBeGreaterThan(0);
    for (const topic of PHI_CORE_NOTICE_TOPICS) {
      const { audience, ...rest } = topic;
      const ladder = audience === PHIS_NOTICE_AUDIENCE_ADMINS ? null : audience.ladder;
      if (ladder !== null) expect(PHI_CORE_LADDERS).toContain(ladder);
      const read = readPhisAddonNotices(
        [{ ...rest, audience: audience === PHIS_NOTICE_AUDIENCE_ADMINS ? audience : { level: audience.level } }],
        ladder === null ? null : { levels: PHI_CORE_LADDER_LEVELS[ladder as keyof typeof PHI_CORE_LADDER_LEVELS], duties: new Set() },
      );
      expect(read.issues, topic.name).toEqual([]);
    }
  });

  it("names each topic once", () => {
    const names = PHI_CORE_NOTICE_TOPICS.map((topic) => topic.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
