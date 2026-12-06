/**
 * Billing content for tests. Every sale's invoice is a full one: a buyer with name and address, each line
 * with its reference, kind and taxability, each tax entry with its taxability (contracts 0.11).
 *
 * `lines` and `totals.taxes` given as overrides are completed where a field is left out entirely -- a line
 * gets the reference `line-<n>`, kind `item` and taxability `taxable` (or `outside-scope` without a rate), a
 * tax entry the taxability `taxable` (or `zero-rated` at rate 0) -- so a test states only what it is about.
 * A field present with `undefined` stays absent, for the tests of what validation refuses.
 */

type Loose = Record<string, unknown>;

export const billingBuyer = {
  name: "Ada Muster", addressLines: ["Seestrasse 5"], postalCode: "8002", city: "Zürich", country: "CH", taxId: null,
};

function completeLine(line: Loose, index: number): Loose {
  return {
    ...("reference" in line ? {} : { reference: `line-${index + 1}` }),
    ...("kind" in line ? {} : { kind: "item" }),
    ...("taxability" in line ? {} : { taxability: line.taxRate === null ? "outside-scope" : "taxable" }),
    ...line,
  };
}

function completeTax(entry: Loose): Loose {
  return { ...("taxability" in entry ? {} : { taxability: entry.rate === "0" ? "zero-rated" : "taxable" }), ...entry };
}

/** A merchant invoice's content that adds up: CHF 33.30 net, 8.1 % tax, CHF 36.00. */
export function billingContent(overrides: Loose = {}) {
  const content: Loose = {
    locale: "de-CH", currency: "CHF", basis: "final",
    seller: { name: "Phisys AG", addressLines: ["Bahnhofstrasse 1"], postalCode: "8000", city: "Zürich", country: "CH", taxId: "CHE-123.456.789 MWST" },
    buyer: billingBuyer,
    lines: [{ description: "PhiVoice AI Pro, yearly", quantity: "1", unit: null, unitMinor: "3600", lineMinor: "3600", taxRate: "8.1", taxCategory: "digital-goods", servicePeriod: null }],
    totals: { net: { currency: "CHF", minor: "3330" }, taxes: [{ rate: "8.1", jurisdiction: "CH", base: { currency: "CHF", minor: "3330" }, tax: { currency: "CHF", minor: "270" } }], total: { currency: "CHF", minor: "3600" } },
    servicePeriod: null, notes: null, payment: null, reminder: null,
    ...overrides,
  };
  if (Array.isArray(content.lines)) content.lines = (content.lines as Loose[]).map(completeLine);
  const totals = content.totals as Loose | undefined;
  if (totals && Array.isArray(totals.taxes)) content.totals = { ...totals, taxes: (totals.taxes as Loose[]).map(completeTax) };
  return content;
}

/** Payment instructions by bank transfer: an IBAN, an ISO 11649 reference, no code, no online payment. */
export function billingPayment(overrides: Loose = {}) {
  return {
    dueAt: "2026-07-01T00:00:00.000Z", reference: "RF18539007547034", referenceType: "iso11649", iban: "CH9300762011623852957", bic: null,
    paymentCode: null, payRoute: null, ...overrides,
  };
}

const QR_IBAN = "CH4431999123000889012";
const QR_REFERENCE = "210000000003139471430009017";

/** A Swiss QR bill payload (Swiss Payment Standards 2.x) for the QR-IBAN and QR reference of the SIX examples. */
export function swissQrPayload(fields: { iban?: string; currency?: string; referenceType?: string; reference?: string } = {}) {
  const lines = [
    "SPC", "0200", "1", fields.iban ?? QR_IBAN,
    "S", "Phisys AG", "Bahnhofstrasse", "1", "8000", "Zürich", "CH",
    "", "", "", "", "", "", "",
    "36.00", fields.currency ?? "CHF",
    "S", "Ada Muster", "Seestrasse", "5", "8002", "Zürich", "CH",
    fields.referenceType ?? "QRR", fields.reference ?? QR_REFERENCE, "Invoice INV-2026-0001", "EPD",
  ];
  return lines.join("\n");
}

/** An EPC069-12 code (version 002) paying a German IBAN in EUR with an ISO 11649 reference. */
export function epcPayload(fields: { iban?: string; amount?: string; structured?: string; unstructured?: string } = {}) {
  return ["BCD", "002", "1", "SCT", "BHBLDEHHXXX", "Phisys GmbH", fields.iban ?? "DE71110220330123456789", fields.amount ?? "EUR12.30", "",
    fields.structured ?? "RF18539007547034", fields.unstructured ?? ""].join("\n");
}

