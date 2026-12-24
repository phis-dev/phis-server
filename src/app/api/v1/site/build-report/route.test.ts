import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("@/lib/api-v1-site-request", () => ({ requirePhisSiteRequest: async () => ({ site: { id: 4, key: "acme" }, error: null }) }));
vi.mock("@/db/site-builds.mts", async (original) => ({
  ...await original<typeof import("@/db/site-builds.mts")>(),
  replacePhisSiteHostBuilds: mocks.replace,
  readPhisSiteBuildHosts: async () => [],
}));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: () => undefined }));

import { PhisSiteBuildHostLimit } from "@/db/site-builds.mts";

import { POST } from "./route";

const post = (body: string) => POST(new NextRequest("http://core.test/api/v1/site/build-report", { method: "POST", body }));
const report = { hostId: "web1", development: false, releases: [] };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.replace.mockResolvedValue("2026-01-02T03:04:05.000Z");
});

describe("POST /api/v1/site/build-report", () => {
  it("records the report for the key's Site and answers Core's version", async () => {
    const response = await post(JSON.stringify(report));
    expect(await response.json()).toMatchObject({ ok: true, recordedAt: "2026-01-02T03:04:05.000Z", coreVersion: expect.any(String) });
    expect(mocks.replace).toHaveBeenCalledWith({}, 4, report);
  });

  it("refuses what is no report as invalid_report, naming the field, a site of the body's choosing included", async () => {
    for (const body of ["no json", JSON.stringify({ ...report, siteId: 9 })]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_report" });
    }
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it("refuses more than 256 KiB", async () => {
    expect((await post(" ".repeat(256 * 1024 + 1))).status).toBe(413);
  });

  it("answers 409 for a host past the Site's limit", async () => {
    mocks.replace.mockRejectedValueOnce(new PhisSiteBuildHostLimit());
    const response = await post(JSON.stringify(report));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/site builds forget/u) });
  });
});
