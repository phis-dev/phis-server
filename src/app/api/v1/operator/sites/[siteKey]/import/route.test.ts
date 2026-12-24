import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ apply: vi.fn(), log: vi.fn(), target: vi.fn(), packages: vi.fn() }));

vi.mock("@/db/site-builds.mts", () => ({ readPhisRunningSitePackages: mocks.packages }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/lib/api-v1-guard", () => ({ guardApiV1: async () => null }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: mocks.log, normalizeLogThrowable: (error: Error) => ({ message: error.message, stack: error.stack }) }));
vi.mock("@/lib/site-transfer/operator-route", async (original) => ({
  ...await original<typeof import("@/lib/site-transfer/operator-route")>(),
  resolvePhisOperatorSite: async () => ({ id: 1, key: "acme", sourceLocale: "en", defaultLocale: "en" }),
}));
vi.mock("@/lib/site-transfer/snapshot", () => ({ readPhisSiteImportTargetConsistently: mocks.target }));
vi.mock("@/lib/site-transfer/apply", async () => {
  class PhisSiteImportError extends Error {
    constructor(readonly cause: unknown, readonly applied: unknown[], readonly contentsApplied: unknown[], readonly failedScope: string | null, readonly conflict: boolean) {
      super(`${failedScope}: ${(cause as Error).message}`);
    }
  }
  return { PhisSiteImportError, applyPhisSiteImport: mocks.apply, validatePhisSiteImportTrees: (_file: unknown, plan: unknown) => plan };
});

import { POST } from "./route";
import { PhisSiteImportError } from "@/lib/site-transfer/apply";
import { buildPhisModulePackages } from "@phis/contracts/site-transfer";

const packages = buildPhisModulePackages([]);
const file = {
  format: "phis-site-transfer",
  version: 2,
  origin: `sha256:${"0".repeat(64)}`,
  sourceLocale: "en",
  modulePackages: packages,
  references: { assets: {}, pages: {} },
  parts: { theme: { version: 1, themes: { default: { label: null, theme: {} } }, live: "default" } },
};
const post = () => POST(new NextRequest("http://core.test/api/v1/operator/sites/acme/import", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ file, dryRun: false, publish: true, force: false, ignoreModuleFingerprint: false }),
}), { params: Promise.resolve({ siteKey: "acme" }) });
const Failure = PhisSiteImportError as unknown as new (cause: unknown, applied: unknown[], contentsApplied: unknown[], failedScope: string | null, conflict: boolean) => Error;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.packages.mockResolvedValue([]);
  mocks.target.mockResolvedValue({
    siteKey: "acme",
    sourceLocale: "en",
    sameOrigin: false,
    modulePackages: packages,
    locales: { available: ["en"], supported: ["en"] },
    current: { theme: { version: 1, themes: {}, live: null } },
    assets: [],
    pages: [],
    openDrafts: [],
    ownedDraftRevisions: {},
    heldContents: new Map(),
  });
});

describe("POST /api/v1/operator/sites/{siteKey}/import", () => {
  it("answers a conflict part way as 409 with what stayed written and the scope it stopped at", async () => {
    const applied = [{ part: "pages", scope: "pages:public/about", revisionId: 7, published: false }];
    mocks.apply.mockRejectedValue(new Failure(new Error("a Working Draft was opened"), applied, [], "theme:default", true));
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "theme:default: a Working Draft was opened", failedScope: "theme:default", applied, contentsApplied: [] });
    expect(mocks.log).toHaveBeenCalledWith("warn", "site.import.failed", expect.not.objectContaining({ error: expect.anything() }));
  });

  it("answers any other failure part way as 500 and logs its cause with the stack", async () => {
    const cause = new Error("connection reset");
    mocks.apply.mockRejectedValue(new Failure(cause, [], [], "pages", false));
    const response = await post();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ failedScope: "pages", applied: [] });
    expect(mocks.log).toHaveBeenCalledWith("error", "site.import.failed", expect.objectContaining({
      error: expect.objectContaining({ message: "connection reset", stack: expect.stringContaining("connection reset") }),
    }));
  });

  it("answers 409 no_build_report while no host has reported a running release", async () => {
    mocks.packages.mockResolvedValue(null);
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "no_build_report" });
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("refuses a body without ignoreModuleFingerprint as malformed", async () => {
    const response = await POST(new NextRequest("http://core.test/api/v1/operator/sites/acme/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file, dryRun: true, publish: false, force: false }),
    }), { params: Promise.resolve({ siteKey: "acme" }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "ignoreModuleFingerprint must be true or false." });
  });
});
