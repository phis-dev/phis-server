import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PhisBillingDocument } from "@phis/contracts/billing";

const mocks = vi.hoisted(() => ({ installed: vi.fn(), names: vi.fn() }));
vi.mock("@/lib/addons/installed", () => ({ getPhisAddonInstalledManifest: mocks.installed }));
vi.mock("@/db/billing.mts", () => ({ readPhisBillingDocumentNumbers: vi.fn(), readPhisBillingSubjectNames: mocks.names }));
vi.mock("@/lib/db", () => ({ getPool: vi.fn() }));

import { phisBillingPayPath, phisBillingWithRecorderNames, readPhisBillingYearParam } from "./routes.ts";

/**
 * "Pay online" on the person's Billing page (`content.payment.payRoute`): Core links the issuer's route with
 * the document's id while the document is open, and offers nothing rather than a link that would fail.
 */
const route = (overrides: Record<string, unknown> = {}) => ({ id: "pay-invoice", method: "GET", path: "invoices/pay", handler: "pay", auth: "site-user", siteScoped: true, ...overrides });
const document = (overrides: Partial<PhisBillingDocument> = {}) => ({
  id: "0b6f4c1e-1111-4222-8333-444455556666", status: "available", source: { kind: "addon", addonId: "@phis/invoices" },
  paymentState: { state: "open", paidMinor: "0", at: "2026-06-01T00:00:00.000Z" },
  content: { payment: { payRoute: "pay-invoice" } }, ...overrides,
}) as PhisBillingDocument;

describe("where a person pays a document online", () => {
  beforeEach(() => {
    mocks.installed.mockReset().mockReturnValue({ "@phis/invoices": { manifest: { apiRoutes: [route()] } } });
  });

  it("links the issuer's GET route for a signed-in person, with the document's id", () => {
    expect(phisBillingPayPath(document())).toBe("/api/v1/addons/phis/invoices/invoices/pay?documentId=0b6f4c1e-1111-4222-8333-444455556666");
    expect(phisBillingPayPath(document({ paymentState: { state: "partially-paid", paidMinor: "1", at: "2026-06-02T00:00:00.000Z" } }))).not.toBeNull();
  });

  it("offers nothing for a document that is paid, written off, not available, without a route, or whose route is gone or not one to link", () => {
    expect(phisBillingPayPath(document({ paymentState: { state: "paid", paidMinor: "1", at: "2026-06-02T00:00:00.000Z" } }))).toBeNull();
    expect(phisBillingPayPath(document({ paymentState: { state: "written-off", paidMinor: "0", at: "2026-06-02T00:00:00.000Z" } }))).toBeNull();
    expect(phisBillingPayPath(document({ status: "pending" }))).toBeNull();
    expect(phisBillingPayPath(document({ content: { payment: { payRoute: null } } } as never))).toBeNull();
    mocks.installed.mockReturnValue({});
    expect(phisBillingPayPath(document())).toBeNull();
    for (const changed of [route({ method: "POST" }), route({ auth: "site-admin" }), route({ path: "invoices/:id/pay" }), route({ id: "other" })]) {
      mocks.installed.mockReturnValue({ "@phis/invoices": { manifest: { apiRoutes: [changed] } } });
      expect(phisBillingPayPath(document())).toBeNull();
    }
  });
});

/** Accounting's answers name who recorded a settlement or a write-off by hand, from the member's display name. */
describe("the names of the people who recorded", () => {
  const settlement = (recordedBy: string | null) => ({ at: "2026-06-01T00:00:00.000Z", minor: "100", method: "cash" as const, paymentId: null, reference: null,
    recordedBy, recordedAt: "2026-06-01T00:00:00.000Z" });

  it("reads every subject once and answers null for one it does not know and for none", async () => {
    mocks.names.mockResolvedValue(new Map([["subject-a", "Ada Lovelace"]]));
    const named = await phisBillingWithRecorderNames(4, [
      { id: "1", settlements: [settlement("subject-a"), settlement(null), settlement("subject-gone")], writtenOff: null },
      { id: "2", settlements: [], writtenOff: { at: "2026-06-02T00:00:00.000Z", reason: "Insolvent", recordedBy: "subject-a" } },
    ]);
    expect(mocks.names).toHaveBeenCalledWith(undefined, 4, ["subject-a", "subject-gone", "subject-a"]);
    expect(named[0]!.settlements.map(entry => entry.recordedByName)).toEqual(["Ada Lovelace", null, null]);
    expect(named[0]).toMatchObject({ id: "1", writtenOff: null });
    expect(named[1]!.writtenOff).toEqual({ at: "2026-06-02T00:00:00.000Z", reason: "Insolvent", recordedBy: "subject-a", recordedByName: "Ada Lovelace" });
  });
});

describe("the year a person filters by", () => {
  it("begins and ends at midnight in the Site's time zone", () => {
    expect(readPhisBillingYearParam("2026", "Europe/Zurich")).toEqual({ from: "2025-12-31T23:00:00.000Z", to: "2026-12-31T23:00:00.000Z" });
    expect(readPhisBillingYearParam("2026", "UTC")).toEqual({ from: "2026-01-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" });
    expect(readPhisBillingYearParam(null, "UTC")).toBeNull();
  });
});
