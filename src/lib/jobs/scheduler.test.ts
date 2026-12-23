import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ claim: vi.fn(), run: vi.fn(async (_input: unknown) => ({ ok: true })), takeOver: vi.fn(async () => [] as unknown[]) }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/addons/jobs", () => ({ PhisAddonJobError: class extends Error {}, runPhisAddonJob: mocks.run }));
vi.mock("@/lib/addons/installed", () => ({
  getPhisAddonInstalledManifest: () => ({ "@unit/jobs": { flags: 1, manifest: { jobs: [{ id: "sync" }] } } }),
}));
vi.mock("@/lib/config-files", () => ({ getDefaultServerPhiRoot: () => "/nowhere" }));
vi.mock("@/lib/instance-identity.mts", () => ({ resolvePhisInstanceId: () => "a" }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: vi.fn(), normalizeLogThrowable: (error: unknown) => error }));
vi.mock("@/db/job-runs.mts", () => ({
  claimPhiJobSlot: mocks.claim, finishPhiJobRun: async () => true, readClaimedPhiJobSlots: async () => new Set(),
  renewPhiJobLease: async () => true, takeOverPhiJobRuns: mocks.takeOver,
}));
vi.mock("@/db/server-addon-sites.mts", () => ({ readPhisAddonReadySiteIds: async () => [] }));
vi.mock("@/db/sites", () => ({ getSiteIdentityById: async () => ({ id: 3, key: "site", timeZone: "UTC" }) }));
vi.mock("./core-jobs", () => ({ findPhiCoreJob: () => null, PHI_CORE_JOBS: [] }));

import { runPhiJobNow, startPhiJobScheduler } from "./scheduler";

const key = { owner: "@unit/jobs", jobId: "sync", siteId: 3 };
const run = { id: "41", ...key, slotAt: "2026-12-22T00:00:00.000Z" };

beforeEach(() => {
  mocks.claim.mockReset();
  mocks.run.mockClear();
});

describe("a job run by hand", () => {
  it("hands the Add-on the ledger's run id", async () => {
    mocks.claim.mockResolvedValue({ outcome: "claimed", run });
    await runPhiJobNow(key);
    expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ runId: "41" }));
  });

  it("asks again after losing a claim made at the same instant, and reports the run that won", async () => {
    mocks.claim.mockResolvedValueOnce({ outcome: "taken" }).mockResolvedValueOnce({ outcome: "skipped", run });
    await expect(runPhiJobNow(key)).resolves.toEqual({ runId: "41", ok: false, error: "A run of this job is still going." });
  });
});

describe("the tick", () => {
  it("does not start a run that the takeover closed", async () => {
    vi.useFakeTimers();
    mocks.takeOver.mockResolvedValueOnce([{ ...run, finishedAt: run.slotAt, error: "used up" }]);
    startPhiJobScheduler();
    await vi.advanceTimersByTimeAsync(20_000);
    vi.useRealTimers();
    expect(mocks.takeOver).toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });
});
