import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  billing: vi.fn(),
  admin: vi.fn(),
  save: vi.fn(),
  read: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  close: vi.fn(),
}));

vi.mock("@/lib/guards/site-admin-api", () => ({ requireSiteBillingApiContext: mocks.billing, requireSiteAdminOnlyApiContext: mocks.admin }));
vi.mock("@/lib/billing/dunning", () => ({ readPhisBillingSettings: mocks.read, savePhisBillingSettings: mocks.save }));
vi.mock("@/lib/billing/documents", () => ({
  createPhisBillingSeries: mocks.create, listPhisBillingSeriesRecords: mocks.list, editPhisBillingSeries: mocks.update, closePhisBillingSeriesById: mocks.close,
  listPhisBillingIssuers: () => [], previewPhisBillingSeries: vi.fn(),
}));

import { GET as getSettings, PUT as putSettings } from "./billing-settings/route";
import { POST as postSeries } from "./billing-series/route";
import { PATCH as patchSeries } from "./billing-series/[id]/route";
import { POST as closeSeries } from "./billing-series/[id]/close/route";

const SITE = { id: 1 };
const ok = { context: { site: SITE, session: { userId: 7 } }, error: null };

function req(method: string) {
  return new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.billing.mockResolvedValue(ok);
  mocks.admin.mockResolvedValue({ context: null, error: NextResponse.json({ error: "Site admin role required." }, { status: 403 }) });
  mocks.read.mockResolvedValue({ version: 0 });
});

describe("Billing settings and number series: write is Admin only", () => {
  it("refuses an Accountant on every write and reaches no writer", async () => {
    const params = { params: Promise.resolve({ id: "1" }) };
    expect((await putSettings(req("PUT"))).status).toBe(403);
    expect((await postSeries(req("POST"))).status).toBe(403);
    expect((await patchSeries(req("PATCH"), params)).status).toBe(403);
    expect((await closeSeries(req("POST"), params)).status).toBe(403);
    for (const mock of [mocks.save, mocks.create, mocks.update, mocks.close]) expect(mock).not.toHaveBeenCalled();
  });

  it("still lets an Accountant read the settings", async () => {
    expect((await getSettings(req("GET"))).status).toBe(200);
    expect(mocks.read).toHaveBeenCalled();
  });
});
