import { describe, expect, it } from "vitest";
import type { PhisBillingDocument } from "@phis/contracts/billing";

import { renderPhisBillingContentPage } from "./content-page.ts";
import { readPhisBillingContent } from "./validation.ts";
import { billingContent, billingPayment } from "../../../test/billing-fixtures.ts";

const page = (content: ReturnType<typeof readPhisBillingContent>, fields: Partial<PhisBillingDocument> = {}, correctsNumber: string | null = null) =>
  renderPhisBillingContentPage({ label: "Document", number: "D-1", issuedAt: "2026-11-27T10:00:00Z", content, ...fields } as PhisBillingDocument, { correctsNumber });

describe("Core's page of an issued document's content", () => {
  it("escapes every value and loads nothing", () => {
    const content = readPhisBillingContent(billingContent({ notes: "<script>alert(1)</script>", lines: [{ description: "A & B \"quoted\" <b>", quantity: "1", unit: null,
      unitMinor: "3600", lineMinor: "3600", taxRate: "8.1", taxCategory: "digital-goods", servicePeriod: null }] }), "confirmation");
    const html = page(content, { label: "Confirmation <1>", number: "C-1" });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("A &amp; B &quot;quoted&quot; &lt;b&gt;");
    expect(html).toContain("Confirmation &lt;1&gt; C-1");
    expect(html).not.toMatch(/<(script|link|img|iframe)\b/u);
    expect(html).toMatch(/CHF\s*36\.00/u);
    // A tax line names the jurisdiction whose rate it charged.
    expect(html).toContain("8.1 % (CH)");
    expect(html).toContain("CHE-123.456.789 MWST");
  });

  it("prints a tax without a rate where the tax service stated none", () => {
    const content = readPhisBillingContent(billingContent({ totals: { net: { currency: "CHF", minor: "3330" }, total: { currency: "CHF", minor: "3600" },
      taxes: [{ rate: null, jurisdiction: "US-CA", taxability: "taxable", base: { currency: "CHF", minor: "3330" }, tax: { currency: "CHF", minor: "270" } }] } }), "confirmation");
    const html = page(content);
    expect(html).toMatch(/<td colspan="2">[^<]* \(US-CA\)<\/td>/u);
    expect(html).not.toMatch(/null|undefined| %/u);
  });

  it("prints nothing for a seller without a tax number, and says why an untaxed line and base carry no tax", () => {
    const content = readPhisBillingContent(billingContent({
      locale: "en-CH",
      seller: { name: "Small Shop", addressLines: ["Lane 1"], postalCode: "3000", city: "Bern", country: "CH", taxId: null },
      lines: [{ description: "Service", quantity: "1", unit: null, unitMinor: "5000", lineMinor: "5000", taxRate: null, taxCategory: "service", taxability: "not-registered", servicePeriod: null },
        { reference: "promo", kind: "discount", description: "Loyalty", quantity: "1", unit: null, unitMinor: "500", lineMinor: "500", taxRate: null, taxCategory: "service",
          taxability: "not-registered", servicePeriod: null }],
      totals: { net: { currency: "CHF", minor: "4500" }, taxes: [], total: { currency: "CHF", minor: "4500" } },
    }), "invoice");
    const html = page(content);
    expect(html).toContain("Small Shop<br>Lane 1<br>3000 Bern<br>CH</address>");
    expect(html).not.toMatch(/null|undefined|MWST|VAT \d/u);
    expect(html).toContain("No VAT charged");
    // A discount is printed subtracted.
    expect(html).toMatch(/&minus;CHF\s*5\.00/u);
    const reverse = readPhisBillingContent(billingContent({ locale: "de-CH",
      lines: [{ description: "Consulting", quantity: "1", unit: null, unitMinor: "1000", lineMinor: "1000", taxRate: "0", taxCategory: "service", taxability: "reverse-charge", servicePeriod: null }],
      totals: { net: { currency: "CHF", minor: "1000" }, taxes: [{ rate: "0", jurisdiction: "DE", taxability: "reverse-charge", base: { currency: "CHF", minor: "1000" }, tax: { currency: "CHF", minor: "0" } }],
        total: { currency: "CHF", minor: "1000" } } }), "invoice");
    expect(page(reverse)).toContain("Steuerschuldnerschaft des Leistungsempfängers (DE)");
  });

  it("prints the buyer's customer number below the buyer's address only where Core set one", () => {
    const content = readPhisBillingContent(billingContent({ locale: "de-CH" }), "invoice");
    expect(page(content, { customerNumber: "PHI-0001234" })).toMatch(/<br><small>Kundennummer PHI-0001234<\/small><\/address><\/header>/u);
    const english = readPhisBillingContent(billingContent({ locale: "en-CH" }), "invoice");
    expect(page(english, { customerNumber: "PHI-0001234" })).toContain("Customer number PHI-0001234");
    const none = page(content, { customerNumber: null });
    expect(none).not.toContain("Kundennummer");
    expect(none).not.toMatch(/null|undefined/u);
  });

  it("lays out a reminder: its level, the invoice, what is open, its own lines and the new due date", () => {
    const content = readPhisBillingContent(billingContent({ locale: "de-CH",
      lines: [{ reference: "fee", kind: "fee", description: "Mahngebühr", quantity: "1", unit: null, unitMinor: "2000", lineMinor: "2000", taxRate: null, taxCategory: "general",
        taxability: "outside-scope", servicePeriod: null }],
      totals: { net: { currency: "CHF", minor: "2000" }, taxes: [], total: { currency: "CHF", minor: "2000" } },
      payment: billingPayment({ dueAt: "2026-12-20T00:00:00.000Z" }), reminder: { level: 2, openMinor: "3600" } }), "reminder");
    const html = page(content, { label: "Mahnung", number: "M-7" }, "INV-2026-0001");
    expect(html).toContain("2. Mahnung</strong> &middot; Rechnung INV-2026-0001");
    expect(html).toMatch(/Offener Betrag: CHF\s*36\.00/u);
    expect(html).toContain("Mahngebühr<br><small>Nicht steuerbar</small>");
    expect(html).toContain("Fällig am: 20. Dezember 2026");
    expect(html).toContain("IBAN CH93 0076 2011 6238 5295 7");
    expect(html).toContain("Referenz RF18539007547034");
  });
});
