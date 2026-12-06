import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({ guard: vi.fn(), read: vi.fn(), rows: vi.fn() }));

vi.mock("@/lib/guards/site-admin-api", () => ({ requireSiteAuthenticatedApiContext: mocks.guard }));
vi.mock("@/lib/billing/capability", () => ({ listPhisBillingListeners: () => [] }));
vi.mock("@/lib/billing/documents", () => ({ getPhisBillingDocumentFor: mocks.read }));
vi.mock("@/lib/billing/routes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/billing/routes")>()),
  phisBillingListRows: mocks.rows,
}));

import { GET } from "./route";

const ID = "0b6f4c1e-1111-4222-8333-444455556666";
const ask = (id = ID) => GET(new NextRequest(`https://site.test/api/site/account/billing-documents/${id}`), { params: Promise.resolve({ id }) });
const CONTENT = { currency: "CHF", lines: [], payment: { dueAt: "2026-07-01T00:00:00.000Z", iban: "CH9300762011623852957", reference: null, referenceType: "none" } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.guard.mockResolvedValue({ error: null, context: { site: { id: 4 }, session: { userId: 12 } } });
});

/** The person's own document for the detail of "Invoices and receipts": the list row with its content. */
describe("GET /api/site/account/billing-documents/{id}", () => {
  it("answers the person's own document as its list row with the content, read as the person and never as staff", async () => {
    mocks.read.mockResolvedValue({ id: ID, content: CONTENT });
    mocks.rows.mockResolvedValue([{ id: ID, correctsNumber: null, payPath: "/pay" }]);
    const response = await ask();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ document: { id: ID, correctsNumber: null, payPath: "/pay", content: CONTENT } });
    const [actor, id] = mocks.read.mock.calls[0]! as [{ siteId: number; addonId: null; actorUserId: number; billingStaff: () => Promise<boolean> }, string];
    expect(actor).toMatchObject({ siteId: 4, addonId: null, actorUserId: 12 });
    expect(await actor.billingStaff()).toBe(false);
    expect(id).toBe(ID);
    expect(mocks.rows).toHaveBeenCalledWith(4, [{ id: ID, content: CONTENT }], { payLinks: true });
  });

  it("answers 404 for a document that is not the person's, and the guard's refusal for nobody signed in", async () => {
    mocks.read.mockResolvedValue(null);
    expect((await ask()).status).toBe(404);
    mocks.guard.mockResolvedValue({ error: NextResponse.json({ error: "Authentication required." }, { status: 401 }), context: null });
    expect((await ask()).status).toBe(401);
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });
});
