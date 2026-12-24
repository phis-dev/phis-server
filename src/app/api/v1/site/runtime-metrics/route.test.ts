import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), site: vi.fn(), record: vi.fn(), raise: vi.fn(), log: vi.fn() }));

vi.mock("@/lib/notices/raise", () => ({ raisePhiCoreNotice: mocks.raise, resolvePhiCoreNotice: vi.fn() }));
vi.mock("@/lib/log", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/log")>()), logRuntimeEvent: mocks.log }));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: mocks.guard }));
vi.mock("@/lib/site-context", () => ({ resolveSiteFromHeaders: mocks.site }));
vi.mock("@/lib/runtime-metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runtime-metrics")>()),
  recordPhisSiteMemorySample: mocks.record,
}));

import { POST } from "./route";

const report = (body: unknown) => POST(new NextRequest("https://core.test/api/v1/site/runtime-metrics", {
  method: "POST",
  body: JSON.stringify(body),
}));

/* The Site names its process the way phis-ui's `readPhiSiteInstanceId` does: `single` or the unit's number. */
describe("POST /api/v1/site/runtime-metrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.guard.mockResolvedValue(null);
    mocks.site.mockResolvedValue({ id: 7, key: "acme" });
  });

  it("records a sample under `single` and under an instance number", async () => {
    for (const instanceId of ["single", "1", "12", "9999"]) {
      expect((await report({ instanceId, rssBytes: 1024 })).status).toBe(200);
    }
    expect(mocks.record).toHaveBeenCalledTimes(4);
    expect(mocks.record).toHaveBeenCalledWith({ siteId: 7, instanceId: "9999", rssBytes: 1024 });
  });

  it("refuses any other name", async () => {
    for (const instanceId of ["", "0", "01", "10000", "-1", "1.5", "Single", "web-1", "x".repeat(255)]) {
      expect((await report({ instanceId, rssBytes: 1024 })).status).toBe(400);
    }
    expect(mocks.record).not.toHaveBeenCalled();
  });

  const kill = (unit: string, at = "2026-12-24T19:00:00Z") => ({ unit, host: "web-1.example", at });
  const send = (memoryKills: unknown) => report({ instanceId: "1", rssBytes: 1024, memoryKills });

  it("logs each kill for lack of memory and raises its notice, oldest first", async () => {
    const response = await send([kill("build", "2026-12-24T19:05:00Z"), kill("2"), kill("single")]);
    expect(response.status).toBe(200);
    expect(mocks.raise.mock.calls.map(([input]) => input)).toEqual([
      { siteId: 7, topic: "site-memory-killed", key: "instance", params: { unit: "phis-site-acme@2.service", host: "web-1.example", at: "2026-12-24T19:00:00Z" } },
      { siteId: 7, topic: "site-memory-killed", key: "instance", params: { unit: "phis-site-acme.service", host: "web-1.example", at: "2026-12-24T19:00:00Z" } },
      { siteId: 7, topic: "site-memory-killed", key: "build", params: { unit: "phis-site-acme@build.service", host: "web-1.example", at: "2026-12-24T19:05:00Z" } },
    ]);
    expect(mocks.log).toHaveBeenCalledWith("error", "site.memory.killed", expect.objectContaining({
      siteKey: "acme", meta: { siteId: 7, unit: "2", host: "web-1.example", at: "2026-12-24T19:00:00Z" },
    }));
    expect(mocks.log).toHaveBeenCalledTimes(3);
  });

  it("refuses a malformed memoryKills as a whole, and more than 50", async () => {
    const malformed: unknown[] = [
      null, "x", {}, [null], [[]], [kill("0")], [kill("Build")], [{ ...kill("1"), host: "a b" }], [{ ...kill("1"), host: "" }],
      [kill("1", "2026-12-24 19:00:00")], [kill("1", "2026-13-24T19:00:00Z")], [{ unit: "1", host: "h" }],
      [{ ...kill("1"), extra: 1 }], [kill("1"), kill("x")], Array.from({ length: 51 }, () => kill("1")),
    ];
    for (const memoryKills of malformed) expect((await send(memoryKills)).status, JSON.stringify(memoryKills)).toBe(400);
    expect(mocks.record).not.toHaveBeenCalled();
    expect(mocks.raise).not.toHaveBeenCalled();
    expect((await send(Array.from({ length: 50 }, () => kill("1")))).status).toBe(200);
    expect(mocks.raise).toHaveBeenCalledTimes(50);
  });

  it("answers ok where the notice cannot be written, and logs that", async () => {
    mocks.raise.mockRejectedValue(new Error("no database"));
    expect((await send([kill("1"), kill("2")])).status).toBe(200);
    expect(mocks.raise).toHaveBeenCalledTimes(2);
    expect(mocks.log).toHaveBeenCalledWith("error", "notice.core_failed", expect.objectContaining({
      meta: { siteId: 7, topic: "site-memory-killed", key: "instance" },
    }));
  });
});
