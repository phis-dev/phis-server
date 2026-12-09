import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  save: vi.fn(),
  read: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  close: vi.fn(),
  preview: vi.fn(),
}));

vi.mock("@/lib/guards/site-admin-api", () => ({ requireSiteAccountingSettingsApiContext: mocks.settings }));
vi.mock("@/lib/billing/dunning", () => ({ readPhisBillingSettings: mocks.read, savePhisBillingSettings: mocks.save }));
vi.mock("@/lib/billing/documents", () => ({
  createPhisBillingSeries: mocks.create, listPhisBillingSeriesRecords: mocks.list, editPhisBillingSeries: mocks.update, closePhisBillingSeriesById: mocks.close,
  listPhisBillingIssuers: () => [], previewPhisBillingSeries: mocks.preview,
}));

import { GET as getSettings, PUT as putSettings } from "./billing-settings/route";
import { GET as getSeries, POST as postSeries } from "./billing-series/route";
import { POST as previewSeries } from "./billing-series/preview/route";
import { PATCH as patchSeries } from "./billing-series/[id]/route";
import { POST as closeSeries } from "./billing-series/[id]/close/route";

const SITE = { id: 1 };
const ok = { context: { site: SITE, session: { userId: 7 } }, error: null };

function req(method: string) {
  return new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.mockImplementation(async () => ({ context: null, error: NextResponse.json({ error: "Not permitted." }, { status: 403 }) }));
  mocks.read.mockResolvedValue({ version: 0 });
  mocks.list.mockResolvedValue([]);
});

/*
 * Billing settings and number series are Accounting > Settings: a Manager on `@phis/server/core:accounting`
 * who works in Accounting, and the Admin (owner, 2026-12-09) -- one guard for reading and writing them.
 */
describe("Billing settings and number series: a Manager on the accounting ladder", () => {
  it("refuses whoever the Settings guard refuses, reading or writing, and reaches nothing behind it", async () => {
    const params = { params: Promise.resolve({ id: "1" }) };
    for (const response of [
      await getSettings(req("GET")), await putSettings(req("PUT")), await getSeries(req("GET")), await postSeries(req("POST")),
      await previewSeries(req("POST")), await patchSeries(req("PATCH"), params), await closeSeries(req("POST"), params),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Not permitted." });
    }
    for (const mock of [mocks.read, mocks.save, mocks.list, mocks.create, mocks.update, mocks.close, mocks.preview]) expect(mock).not.toHaveBeenCalled();
  });

  it("lets the Settings guard's holder read the settings and the series", async () => {
    mocks.settings.mockResolvedValue(ok);
    expect((await getSettings(req("GET"))).status).toBe(200);
    expect((await getSeries(req("GET"))).status).toBe(200);
    expect(mocks.read).toHaveBeenCalled();
    expect(mocks.list).toHaveBeenCalled();
  });
});
