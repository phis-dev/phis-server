import type { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { waitForPhisAddonConvergence } from "./addons.mts";

/** A pool answering `listPhisServerInstances` with one list of rows per poll. */
function poolAnswering(polls: Array<Array<{ id: string; digest: string; ready: boolean }>>) {
  let call = 0;
  return {
    query: async () => {
      const rows = polls[Math.min(call, polls.length - 1)]!;
      call += 1;
      return {
        rows: rows.map((row) => ({
          instance_id: row.id,
          release_build_id: "r1",
          addon_manifest_digest: row.digest,
          addon_packages_json: {},
          capability_digests_json: {},
          ready: row.ready,
          last_seen_at: "2026-12-15T00:00:00Z",
          started_at: "2026-12-15T00:00:00Z",
        })),
      };
    },
  } as unknown as Pool;
}

describe("waiting for every instance to serve an Add-on set", () => {
  const clock = () => {
    let now = 0;
    return { now: () => now, sleep: async (ms: number) => { now += ms; } };
  };

  it("waits until every ready instance reports the digest, and ignores one that is not ready", async () => {
    const time = clock();
    const pool = poolAnswering([
      [{ id: "a", digest: "old", ready: true }, { id: "b", digest: "new", ready: true }, { id: "c", digest: "old", ready: false }],
      [{ id: "a", digest: "new", ready: true }, { id: "b", digest: "new", ready: true }, { id: "c", digest: "old", ready: false }],
    ]);
    const result = await waitForPhisAddonConvergence(pool, { digest: "new", timeoutSeconds: 60, ...time });
    expect(result).toMatchObject({ converged: true, serving: ["a", "b"], lagging: [], waitedSeconds: 2 });
  });

  it("gives up after the timeout and names who lags", async () => {
    const time = clock();
    const pool = poolAnswering([[{ id: "a", digest: "old", ready: true }]]);
    const result = await waitForPhisAddonConvergence(pool, { digest: "new", timeoutSeconds: 10, ...time });
    expect(result).toMatchObject({ converged: false, lagging: [{ instanceId: "a", addonManifestDigest: "old" }] });
    expect(result.waitedSeconds).toBeGreaterThanOrEqual(10);
  });

  it("is converged when no instance is ready to serve anything", async () => {
    const result = await waitForPhisAddonConvergence(poolAnswering([[]]), { digest: "new", timeoutSeconds: 10, ...clock() });
    expect(result).toMatchObject({ converged: true, serving: [] });
  });
});
