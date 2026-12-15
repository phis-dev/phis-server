import { describe, expect, it } from "vitest";

import {
  PhisBillingError, phisBillingRetainUntil, readPhisBillingContent, readPhisBillingDayOrInstant, readPhisBillingIssuer,
} from "./validation.ts";
import { phisBillingDerivePaymentState, phisBillingHasPaymentState } from "./payment-state.ts";
import { billingContent, billingPayment, swissQrPayload } from "../../../test/billing-fixtures.ts";

type Kind = "invoice" | "credit-note" | "reminder" | "receipt" | "confirmation";
const refused = (value: unknown, kind: Kind = "invoice") => expect(() => readPhisBillingContent(value, kind)).toThrow(PhisBillingError);
const admitted = (value: unknown, kind: Kind = "invoice") => readPhisBillingContent(value, kind);
const line = (overrides: Record<string, unknown> = {}) =>
  ({ description: "Line", quantity: "1", unit: null, unitMinor: "1000", lineMinor: "1000", taxRate: null, taxCategory: "general", servicePeriod: null, ...overrides });
const untaxed = (lines: unknown[], minor = "1000") => billingContent({ lines, totals: { net: { currency: "CHF", minor }, taxes: [], total: { currency: "CHF", minor } } });

describe("issued document content", () => {
  it("admits a document whose total is the net plus the taxes", () => {
    const content = admitted(billingContent());
    expect(content.totals.total).toEqual({ currency: "CHF", minor: "3600" });
    expect(content.seller.name).toBe("Phisys AG");
    expect(content.lines[0]).toMatchObject({ reference: "line-1", kind: "item", taxability: "taxable" });
    expect(content.totals.taxes[0]!.taxability).toBe("taxable");
    expect(content.reminder).toBeNull();
  });

  it("refuses totals that do not add up, another currency, and payment on a receipt", () => {
    refused(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, taxes: [], total: { currency: "CHF", minor: "3600" } } }));
    refused(billingContent({ totals: { net: { currency: "EUR", minor: "3600" }, taxes: [], total: { currency: "EUR", minor: "3600" } } }));
    refused(billingContent({ lines: [] }));
    refused(billingContent({ currency: "XXX" }));
    // Each tax line names its jurisdiction, or null; a missing one is refused, never read as none.
    const tax = { rate: "8.1", base: { currency: "CHF", minor: "3330" }, tax: { currency: "CHF", minor: "270" } };
    refused(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, taxes: [tax], total: { currency: "CHF", minor: "3600" } } }));
    refused(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, taxes: [{ ...tax, jurisdiction: "ch" }], total: { currency: "CHF", minor: "3600" } } }));
    expect(admitted(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, taxes: [{ ...tax, jurisdiction: null }],
      total: { currency: "CHF", minor: "3600" } } })).totals.taxes[0]!.jurisdiction).toBeNull();
    // A tax service may state no rate: null is read as none, never as 0; anything but a percentage or null is refused.
    expect(admitted(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, taxes: [{ ...tax, rate: null, jurisdiction: "US-CA", taxability: "taxable" }],
      total: { currency: "CHF", minor: "3600" } } })).totals.taxes[0]!.rate).toBeNull();
    refused(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, taxes: [{ ...tax, rate: undefined, jurisdiction: "CH", taxability: "taxable" }],
      total: { currency: "CHF", minor: "3600" } } }));
    refused(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, taxes: [{ ...tax, rate: 8.1, jurisdiction: "CH", taxability: "taxable" }],
      total: { currency: "CHF", minor: "3600" } } }));
    refused(billingContent({ payment: billingPayment() }), "receipt");
  });

  it("reads each line's reference, kind and taxability, and each tax entry's taxability", () => {
    refused(untaxed([line({ reference: undefined })]));
    refused(untaxed([line({ kind: "refund" })]));
    refused(untaxed([line({ taxability: undefined })]));
    refused(untaxed([line({ taxability: "free" })]));
    refused(untaxed([line({ reference: "a" }), line({ reference: "a" })], "2000"));
    // Interest is damages: never taxable.
    refused(untaxed([line({ kind: "interest", taxability: "taxable" })]));
    const lines = admitted(untaxed([line({ reference: "sku-1" }), line({ reference: "shipping", kind: "shipping" }), line({ reference: "promo", kind: "discount" })], "1000")).lines;
    expect(lines.map(entry => [entry.reference, entry.kind])).toEqual([["sku-1", "item"], ["shipping", "shipping"], ["promo", "discount"]]);
    // A reverse-charged base is an entry of its own, beside a taxed one, and carries no tax.
    const both = admitted(billingContent({ totals: { net: { currency: "CHF", minor: "4330" }, total: { currency: "CHF", minor: "4600" }, taxes: [
      { rate: "8.1", jurisdiction: "CH", taxability: "taxable", base: { currency: "CHF", minor: "3330" }, tax: { currency: "CHF", minor: "270" } },
      { rate: "0", jurisdiction: "DE", taxability: "reverse-charge", base: { currency: "CHF", minor: "1000" }, tax: { currency: "CHF", minor: "0" } },
    ] } }));
    expect(both.totals.taxes.map(entry => entry.taxability)).toEqual(["taxable", "reverse-charge"]);
    refused(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, total: { currency: "CHF", minor: "3600" }, taxes: [
      { rate: "8.1", jurisdiction: "CH", taxability: "exempt", base: { currency: "CHF", minor: "3330" }, tax: { currency: "CHF", minor: "270" } }] } }));
    refused(billingContent({ totals: { net: { currency: "CHF", minor: "3060" }, total: { currency: "CHF", minor: "3600" }, taxes: [
      { rate: "8.1", jurisdiction: "CH", base: { currency: "CHF", minor: "3330" }, tax: { currency: "CHF", minor: "270" } },
      { rate: "8.10", jurisdiction: "CH", base: { currency: "CHF", minor: "3330" }, tax: { currency: "CHF", minor: "270" } }] } }));
  });

  it("requires a buyer with an address on an invoice, credit note and reminder, never on a receipt; a seller's tax id may be null", () => {
    refused(billingContent({ buyer: null }));
    refused(billingContent({ buyer: null }), "credit-note");
    refused(billingContent({ buyer: { name: "Ada", addressLines: [], postalCode: null, city: null, country: "CH", taxId: null } }));
    expect(admitted(billingContent({ buyer: null }), "receipt").buyer).toBeNull();
    const seller = { name: "Kleinfirma", addressLines: ["Weg 1"], postalCode: "3000", city: "Bern", country: "CH", taxId: null };
    expect(admitted(untaxed([line({ taxability: "not-registered" })]) as never).seller.taxId).toBe("CHE-123.456.789 MWST");
    expect(admitted({ ...untaxed([line({ taxability: "not-registered" })]), seller }).seller.taxId).toBeNull();
  });

  it("reads a reminder: its level and open amount, its new due date, only fee and interest lines, possibly none", () => {
    const reminder = (overrides: Record<string, unknown>) => billingContent({ lines: [], totals: { net: { currency: "CHF", minor: "0" }, taxes: [], total: { currency: "CHF", minor: "0" } },
      payment: billingPayment(), reminder: { level: 1, openMinor: "3600" }, ...overrides });
    expect(admitted(reminder({}), "reminder").reminder).toEqual({ level: 1, openMinor: "3600" });
    refused(reminder({ reminder: null }), "reminder");
    refused(reminder({ payment: null }), "reminder");
    refused(reminder({ reminder: { level: 0, openMinor: "3600" } }), "reminder");
    refused(reminder({ reminder: { level: 2, openMinor: "0" } }), "reminder");
    refused(billingContent({ reminder: { level: 1, openMinor: "3600" } }), "invoice");
    const fee = reminder({ lines: [line({ reference: "fee", kind: "fee", unitMinor: "2000", lineMinor: "2000", taxability: "outside-scope" }),
      line({ reference: "interest", kind: "interest", unitMinor: "150", lineMinor: "150", taxability: "outside-scope" })],
    totals: { net: { currency: "CHF", minor: "2150" }, taxes: [], total: { currency: "CHF", minor: "2150" } } });
    expect(admitted(fee, "reminder").lines.map(entry => entry.kind)).toEqual(["fee", "interest"]);
    refused(reminder({ lines: [line({ kind: "item" })], totals: { net: { currency: "CHF", minor: "1000" }, taxes: [], total: { currency: "CHF", minor: "1000" } } }), "reminder");
  });

  it("reads payment instructions: reference by type and check digits, QR reference with a QR-IBAN, a code that encodes them", () => {
    expect(admitted(billingContent({ payment: billingPayment() })).payment).toMatchObject({ referenceType: "iso11649", paymentCode: null, payRoute: null });
    refused(billingContent({ payment: billingPayment({ iban: "CH93 0076 2011 6238 5295 7" }) }));
    refused(billingContent({ payment: billingPayment({ iban: "CH9300762011623852958" }) }));
    refused(billingContent({ payment: billingPayment({ reference: "RF19539007547034" }) }));
    refused(billingContent({ payment: billingPayment({ referenceType: "none" }) }));
    refused(billingContent({ payment: billingPayment({ reference: null }) }));
    expect(admitted(billingContent({ payment: billingPayment({ reference: null, referenceType: "none" }) })).payment!.reference).toBeNull();
    // The Swiss-only field is gone: what is kept is the generic code, and nothing else of the input.
    expect(admitted(billingContent({ payment: billingPayment({ swissQr: "SPC" }) })).payment).not.toHaveProperty("swissQr");
    const qr = billingPayment({ iban: "CH4431999123000889012", referenceType: "qr-reference", reference: "21 00000 00003 13947 14300 09017" });
    expect(admitted(billingContent({ payment: { ...qr, paymentCode: { scheme: "swiss-qr-bill", payload: swissQrPayload() } } })).payment!.paymentCode!.scheme).toBe("swiss-qr-bill");
    // A QR-IBAN is paid with a QR reference and nothing else, and a QR reference only to a QR-IBAN.
    refused(billingContent({ payment: billingPayment({ iban: "CH4431999123000889012" }) }));
    refused(billingContent({ payment: { ...qr, iban: "CH9300762011623852957" } }));
    refused(billingContent({ payment: { ...qr, paymentCode: { scheme: "swiss-qr-bill", payload: swissQrPayload({ reference: "210000000003139471430009026" }) } } }));
    refused(billingContent({ payment: billingPayment({ bic: "UBS" }) }));
    expect(admitted(billingContent({ payment: billingPayment({ bic: "UBSWCHZH80A", payRoute: "pay-invoice" }) })).payment).toMatchObject({ bic: "UBSWCHZH80A", payRoute: "pay-invoice" });
    refused(billingContent({ payment: billingPayment({ payRoute: "/shop/pay" }) }));
  });

  it("reads the issuer of the kind asked and the retention to the end of the year plus the Site's period", () => {
    expect(readPhisBillingIssuer({ kind: "merchant", name: "Phisys AG", taxId: null }, "merchant")).toEqual({ kind: "merchant", name: "Phisys AG", taxId: null });
    expect(() => readPhisBillingIssuer({ kind: "provider", name: "Link", taxId: null }, "merchant")).toThrow(PhisBillingError);
    expect(phisBillingRetainUntil("2026-06-30T12:00:00.000Z", "UTC", 10)).toBe("2037-01-01T00:00:00.000Z");
    expect(phisBillingRetainUntil("2026-06-30T12:00:00.000Z", "UTC", 8)).toBe("2035-01-01T00:00:00.000Z");
  });

  it("counts the retention in the Site's time zone: the year of the issue and the 1 January it ends on", () => {
    // 31 December in UTC, already 1 January in Zurich: a document of 2027 there, kept until 1 January 2038 there.
    expect(phisBillingRetainUntil("2026-12-31T23:30:00.000Z", "Europe/Zurich", 10)).toBe("2037-12-31T23:00:00.000Z");
    expect(phisBillingRetainUntil("2026-12-31T23:30:00.000Z", "UTC", 10)).toBe("2037-01-01T00:00:00.000Z");
    // 1 January in UTC, still 31 December in New York: a document of 2026 there.
    expect(phisBillingRetainUntil("2027-01-01T03:00:00.000Z", "America/New_York", 10)).toBe("2037-01-01T05:00:00.000Z");
    expect(phisBillingRetainUntil("2027-01-01T03:00:00.000Z", "UTC", 10)).toBe("2038-01-01T00:00:00.000Z");
    // The Site's years, not ten.
    expect(phisBillingRetainUntil("2026-12-31T23:30:00.000Z", "Europe/Berlin", 8)).toBe("2035-12-31T23:00:00.000Z");
  });

  it("answers its refusals with the status a route sends", () => {
    expect(new PhisBillingError("invalid_input", "x").status).toBe(400);
    expect(new PhisBillingError("forbidden", "x").status).toBe(403);
    expect(new PhisBillingError("idempotency_conflict", "x").status).toBe(409);
  });
});

describe("the derived payment state", () => {
  const base = { total: { currency: "CHF", minor: "3600" }, creditedMinor: "0", settlements: [], writtenOff: null, issuedAt: "2026-06-01T10:00:00.000Z" };
  const settled = (minor: string, at: string) => ({ at, minor, method: "transfer" as const, paymentId: null, reference: null, recordedBy: null, recordedAt: at });

  it("is open, partially paid and paid by the settlements against what credit notes leave, at the latest settlement", () => {
    expect(phisBillingDerivePaymentState(base)).toEqual({ state: "open", paidMinor: "0", at: base.issuedAt });
    const part = { ...base, settlements: [settled("1000", "2026-06-10T00:00:00.000Z"), settled("600", "2026-06-05T00:00:00.000Z")] };
    expect(phisBillingDerivePaymentState(part)).toEqual({ state: "partially-paid", paidMinor: "1600", at: "2026-06-10T00:00:00.000Z" });
    expect(phisBillingDerivePaymentState({ ...part, creditedMinor: "2000" }).state).toBe("paid");
    // Fully credited, nothing is owed: nothing is open either.
    expect(phisBillingDerivePaymentState({ ...base, creditedMinor: "3600" }).state).toBe("paid");
  });

  it("is written off once written off, keeping what was settled", () => {
    const off = { ...base, settlements: [settled("1000", "2026-06-10T00:00:00.000Z")], writtenOff: { at: "2026-09-01T00:00:00.000Z", reason: "Insolvent", recordedBy: null } };
    expect(phisBillingDerivePaymentState(off)).toEqual({ state: "written-off", paidMinor: "1000", at: "2026-09-01T00:00:00.000Z" });
  });

  it("belongs to an invoice, and to a reminder only where it charges something of its own", () => {
    const content = admitted(billingContent());
    expect(phisBillingHasPaymentState("invoice", content)).toBe(true);
    expect(phisBillingHasPaymentState("receipt", content)).toBe(false);
    expect(phisBillingHasPaymentState("reminder", { ...content, lines: [] })).toBe(false);
    expect(phisBillingHasPaymentState("reminder", content)).toBe(true);
    expect(phisBillingHasPaymentState("invoice", null)).toBe(false);
  });
});

describe("a moment entered in Accounting", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  it("reads a day as its start in the Site's time zone, across summer and winter time, and an instant as given", () => {
    expect(readPhisBillingDayOrInstant("2026-06-10", "at", "Europe/Zurich", now)).toBe("2026-06-09T22:00:00.000Z");
    expect(readPhisBillingDayOrInstant("2026-01-10", "at", "Europe/Zurich", now)).toBe("2026-01-09T23:00:00.000Z");
    expect(readPhisBillingDayOrInstant("2026-03-29", "at", "Europe/Zurich", now)).toBe("2026-03-28T23:00:00.000Z");
    expect(readPhisBillingDayOrInstant("2026-06-10", "at", "UTC", now)).toBe("2026-06-10T00:00:00.000Z");
    expect(readPhisBillingDayOrInstant("2026-06-10T08:30:00+02:00", "at", "UTC", now)).toBe("2026-06-10T06:30:00.000Z");
  });

  it("refuses an impossible day, a moment without a zone, and the future", () => {
    for (const value of ["2026-02-30", "2026-06-10T08:30:00", "10.06.2026", 20260610, "2026-12-07"]) {
      expect(() => readPhisBillingDayOrInstant(value, "at", "Europe/Zurich", now)).toThrow(PhisBillingError);
    }
  });
});
