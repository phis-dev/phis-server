import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), site: vi.fn(), record: vi.fn() }));

vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: mocks.guard }));
vi.mock("@/lib/site-context", () => ({ requireSiteFromRequest: mocks.site }));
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
    mocks.site.mockResolvedValue({ id: 7 });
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
});
