import { describe, expect, it } from "vitest";
import { PHIS_BILLING_PAYMENT_CODE_MAX_BYTES, type PhisBillingPaymentCode } from "@phis/contracts/billing";

import {
  isPhisBillingIban, isPhisBillingIso11649, isPhisBillingQrIban, isPhisBillingQrReference, phisBillingPaymentCodeIssue,
} from "./payment-code.ts";
import { epcPayload, swissQrPayload } from "../../../test/billing-fixtures.ts";

const QR_IBAN = "CH4431999123000889012";
const QR_REFERENCE = "210000000003139471430009017";

const swiss = (payload: string): PhisBillingPaymentCode => ({ scheme: "swiss-qr-bill", payload });
const epc = (payload: string): PhisBillingPaymentCode => ({ scheme: "epc-qr", payload });
const swissFacts = { currency: "CHF", iban: QR_IBAN, reference: QR_REFERENCE, referenceType: "qr-reference" as const };
const epcFacts = { currency: "EUR", iban: "DE71110220330123456789", reference: "RF18 5390 0754 7034", referenceType: "iso11649" as const };

describe("bank transfer details", () => {
  it("checks an IBAN, a QR-IBAN, a QR reference and an ISO 11649 reference by their check digits", () => {
    expect(isPhisBillingIban("CH9300762011623852957")).toBe(true);
    expect(isPhisBillingIban("CH9300762011623852958")).toBe(false);
    expect(isPhisBillingQrIban(QR_IBAN)).toBe(true);
    expect(isPhisBillingQrIban("CH9300762011623852957")).toBe(false);
    expect(isPhisBillingQrReference(QR_REFERENCE)).toBe(true);
    expect(isPhisBillingQrReference("210000000003139471430009018")).toBe(false);
    expect(isPhisBillingIso11649("RF18539007547034")).toBe(true);
    expect(isPhisBillingIso11649("RF19539007547034")).toBe(false);
  });
});

describe("payment codes by scheme", () => {
  it("admits a Swiss QR bill that encodes what the document prints", () => {
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload()), swissFacts)).toBeNull();
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload().replaceAll("\n", "\r\n")), swissFacts)).toBeNull();
  });

  it("refuses a Swiss QR bill with another header, IBAN, currency or reference, or without its trailer", () => {
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload().replace("0200", "0100")), swissFacts)).toMatch(/SPC/u);
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload({ iban: "CH9300762011623852957" })), swissFacts)).toMatch(/IBAN/u);
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload({ currency: "EUR" })), swissFacts)).toMatch(/currency/u);
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload({ referenceType: "SCOR" })), swissFacts)).toMatch(/reference type/u);
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload({ reference: "210000000003139471430009026" })), swissFacts)).toMatch(/reference/u);
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload().replace("\nEPD", "\nEND")), swissFacts)).toMatch(/EPD/u);
  });

  it("holds each scheme to its byte limit and refuses control characters and unknown schemes", () => {
    const long = swissQrPayload().replace("Invoice INV-2026-0001", "x".repeat(PHIS_BILLING_PAYMENT_CODE_MAX_BYTES["swiss-qr-bill"]));
    expect(phisBillingPaymentCodeIssue(swiss(long), swissFacts)).toMatch(/997 bytes/u);
    // Umlauts count as two bytes each.
    const multibyte = epcPayload({ unstructured: "ä".repeat(140), structured: "" });
    expect(phisBillingPaymentCodeIssue(epc(multibyte), { ...epcFacts, referenceType: "none", reference: null })).toMatch(/331 bytes/u);
    expect(phisBillingPaymentCodeIssue(swiss(swissQrPayload().replace("Zürich", "Zü\u0007rich")), swissFacts)).toMatch(/control/u);
    expect(phisBillingPaymentCodeIssue({ scheme: "upi" as never, payload: "x" }, swissFacts)).toMatch(/scheme/u);
  });

  it("admits an EPC code in EUR with the printed IBAN and ISO 11649 reference, and refuses one that is not", () => {
    expect(phisBillingPaymentCodeIssue(epc(epcPayload()), epcFacts)).toBeNull();
    expect(phisBillingPaymentCodeIssue(epc(epcPayload()), { ...epcFacts, currency: "CHF" })).toMatch(/EUR/u);
    expect(phisBillingPaymentCodeIssue(epc(epcPayload({ iban: "CH9300762011623852957" })), epcFacts)).toMatch(/IBAN/u);
    expect(phisBillingPaymentCodeIssue(epc(epcPayload({ structured: "" })), epcFacts)).toMatch(/ISO 11649/u);
    expect(phisBillingPaymentCodeIssue(epc(epcPayload({ unstructured: "Invoice 1" })), epcFacts)).toMatch(/not both/u);
    expect(phisBillingPaymentCodeIssue(epc(epcPayload().replace("BCD", "BCX")), epcFacts)).toMatch(/BCD/u);
  });
});
