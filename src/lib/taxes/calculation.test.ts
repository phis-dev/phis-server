import { describe, expect, it } from "vitest";
import { PhisPaymentAdditionFlag } from "@phis/contracts/payments";
import { PhisTaxCalculationFlag, PhisTaxRateFlag } from "@phis/contracts/taxes";
import { divideHalfUp, formatPhisTaxRate, parsePhisTaxRate, phisTaxOfAmount, spreadPhisTaxAmount } from "./arithmetic.ts";
import {
  calculatePhisTaxWithRates, composePhisTaxTotals, lookupPhisTaxRate, phisTaxEngineLines, splitPhisTaxReversal, type PhisTaxRateRow,
} from "./calculation.ts";
import { PhisTaxError } from "./validation.ts";

const n = (value: number | string) => BigInt(value);

function row(fields: Partial<PhisTaxRateRow> & Pick<PhisTaxRateRow, "country" | "category" | "rate">): PhisTaxRateRow {
  return { id: `${fields.country}/${fields.region ?? "-"}/${fields.category}/${fields.validFrom ?? "2024-01-01"}`, region: null, taxability: "taxable",
    jurisdiction: fields.country === "*" ? "CH" : fields.country, label: "MWST", validFrom: "2024-01-01", validTo: null, flags: 0, checkedAt: null,
    rateMilli: parsePhisTaxRate(fields.rate)!, ...fields };
}

const line = (reference: string, quantity: number, unitMinor: string, taxCategory: "general" | "digital-goods" | "reduced-goods" | "service" = "general") =>
  ({ reference, description: reference, quantity, unitMinor, taxCategory, providerTaxCodes: null, product: null, payee: null });

describe("tax arithmetic", () => {
  it("reads and writes rates in thousandths of a percent", () => {
    expect(parsePhisTaxRate("8.1")).toBe(8100);
    expect(parsePhisTaxRate("19")).toBe(19000);
    expect(parsePhisTaxRate("2.625")).toBe(2625);
    expect(parsePhisTaxRate("0")).toBe(0);
    expect(parsePhisTaxRate("100")).toBe(100000);
    for (const bad of ["8,1", "08", "1.2345", "-1", "100.1", "", "8."]) expect(parsePhisTaxRate(bad)).toBeNull();
    expect(formatPhisTaxRate(8100)).toBe("8.1");
    expect(formatPhisTaxRate(19000)).toBe("19");
    expect(formatPhisTaxRate(2625)).toBe("2.625");
    expect(formatPhisTaxRate(0)).toBe("0");
  });

  it("rounds half up and spreads by largest remainder so the parts add up", () => {
    expect(divideHalfUp(n(5), n(2))).toBe(n(3));
    expect(divideHalfUp(n(4), n(3))).toBe(n(1));
    expect(spreadPhisTaxAmount(n(10), [n(1), n(1), n(1)])).toEqual([n(4), n(3), n(3)]);
    expect(spreadPhisTaxAmount(n(944), [n(9000), n(2700), n(900)])).toEqual([n(674), n(202), n(68)]);
    expect(spreadPhisTaxAmount(n(0), [n(0), n(0)])).toEqual([n(0), n(0)]);
    expect(() => spreadPhisTaxAmount(n(1), [n(0)])).toThrow();
  });

  it("taxes a gross amount from inside and a net amount on top", () => {
    expect(phisTaxOfAmount(n(12600), 8100, "final")).toBe(n(944));
    expect(phisTaxOfAmount(n(12600), 8100, "net")).toBe(n(1021));
    expect(phisTaxOfAmount(n(10800), 8000, "final")).toBe(n(800));
    expect(phisTaxOfAmount(n(999), 0, "net")).toBe(n(0));
  });
});

describe("the rates engine", () => {
  const input = { lineItems: [line("a", 2, "5000"), line("b", 1, "3000", "digital-goods")], shipping: { minor: "1000", taxCategory: "shipping" as const },
    discounts: [{ reference: "d", label: "Ten percent", minor: "1400" }] };

  it("spreads the discounts over every line, shipping included, before any engine is asked", () => {
    const lines = phisTaxEngineLines(input);
    expect(lines.map(entry => [entry.reference, entry.amountMinor])).toEqual([["a", "9000"], ["b", "2700"], ["shipping", "900"]]);
    expect(lines[2]!.taxCategory).toBe("shipping");
  });

  it("takes the most specific row valid on the date", () => {
    const rows = [
      row({ country: "*", category: "*", rate: "0", taxability: "outside-scope" }),
      row({ country: "*", category: "general", rate: "0", taxability: "zero-rated" }),
      row({ country: "US", category: "*", rate: "1" }),
      row({ country: "US", category: "service", rate: "2" }),
      row({ country: "US", region: "US-CA", category: "service", rate: "3", jurisdiction: "US-CA" }),
      row({ country: "CH", category: "*", rate: "7.7", validTo: "2023-12-31", validFrom: "2018-01-01" }),
      row({ country: "CH", category: "*", rate: "8.1" }),
    ];
    expect(lookupPhisTaxRate(rows, "US", "US-CA", "service", "2026-01-01")!.rate).toBe("3");
    expect(lookupPhisTaxRate(rows, "US", "US-NY", "service", "2026-01-01")!.rate).toBe("2");
    expect(lookupPhisTaxRate(rows, "US", null, "general", "2026-01-01")!.rate).toBe("1");
    expect(lookupPhisTaxRate(rows, "FR", null, "general", "2026-01-01")!.taxability).toBe("zero-rated");
    expect(lookupPhisTaxRate(rows, "FR", null, "service", "2026-01-01")!.taxability).toBe("outside-scope");
    expect(lookupPhisTaxRate(rows, "CH", null, "general", "2023-06-01")!.rate).toBe("7.7");
    expect(lookupPhisTaxRate(rows, "CH", null, "general", "2024-01-01")!.rate).toBe("8.1");
    expect(lookupPhisTaxRate([row({ country: "CH", category: "*", rate: "8.1" })], "DE", null, "general", "2026-01-01")).toBeNull();
  });

  it("computes per jurisdiction and rate, spreads the group's tax back, and composes the payment's totals (final)", () => {
    const outcome = calculatePhisTaxWithRates({ lines: phisTaxEngineLines(input), basis: "final", country: "CH", region: null, date: "2026-06-01",
      rows: [row({ country: "CH", category: "*", rate: "8.1" })], homeCountry: "CH", reverseChargeCountry: null });
    expect(outcome.lines.map(entry => entry.taxMinor)).toEqual(["674", "202", "68"]);
    const totals = composePhisTaxTotals(outcome.lines, "final", () => "MWST");
    expect(totals.base).toBe(n(12600));
    expect(totals.tax).toBe(n(944));
    expect(totals.total).toBe(n(12600));
    expect(totals.additions).toEqual([{ kind: "tax", minor: "944", label: "MWST", flags: PhisPaymentAdditionFlag.Inclusive, rate: "8.1", jurisdiction: "CH",
      collectedBy: "merchant", code: null }]);
  });

  it("puts net tax on top", () => {
    const outcome = calculatePhisTaxWithRates({ lines: phisTaxEngineLines(input), basis: "net", country: "CH", region: null, date: "2026-06-01",
      rows: [row({ country: "CH", category: "*", rate: "8.1" })], homeCountry: "CH", reverseChargeCountry: null });
    expect(outcome.lines.map(entry => entry.taxMinor)).toEqual(["729", "219", "73"]);
    const totals = composePhisTaxTotals(outcome.lines, "net", () => "MWST");
    expect([totals.base, totals.tax, totals.total]).toEqual([n(12600), n(1021), n(13621)]);
    expect(totals.additions[0]!.flags).toBe(0);
  });

  it("spreads a discount that names its lines over these alone, the others over what is left, and refuses one past their cost", () => {
    const base = { lineItems: [line("a", 1, "1000"), line("b", 1, "3000")], shipping: { minor: "500", taxCategory: "shipping" as const } };
    const amounts = (discounts: { reference: string; label: string; minor: string; lines?: string[] }[]) =>
      phisTaxEngineLines({ ...base, discounts }).map(entry => entry.amountMinor);
    expect(amounts([{ reference: "code", label: "Code", minor: "400", lines: ["a", "shipping"] }])).toEqual(["733", "3000", "367"]);
    // The general one is stated first and still comes after: 410 over 0, 3000 and 500 is left.
    expect(amounts([{ reference: "all", label: "All", minor: "350" }, { reference: "code", label: "Code", minor: "1000", lines: ["a"] }])).toEqual(["0", "2700", "450"]);
    expect(() => amounts([{ reference: "code", label: "Code", minor: "1001", lines: ["a"] }])).toThrow(expect.objectContaining({ code: "invalid_input" }) as unknown as PhisTaxError);
    expect(() => amounts([{ reference: "one", label: "One", minor: "600", lines: ["a"] }, { reference: "two", label: "Two", minor: "401", lines: ["a"] }]))
      .toThrow(expect.objectContaining({ code: "invalid_input" }) as unknown as PhisTaxError);
  });

  it("refuses a line no row covers, never a silent zero", () => {
    expect(() => calculatePhisTaxWithRates({ lines: phisTaxEngineLines(input), basis: "final", country: "DE", region: null, date: "2026-06-01",
      rows: [row({ country: "CH", category: "*", rate: "8.1" })], homeCountry: "CH", reverseChargeCountry: null }))
      .toThrow(expect.objectContaining({ code: "no_rate" }) as unknown as PhisTaxError);
  });

  it("never reverse-charges a customer of the seller's own VAT area, whatever country the customer is in", () => {
    const lines = phisTaxEngineLines({ lineItems: [line("app", 1, "10000", "digital-goods")], discounts: [] } as never);
    // CH and LI are one VAT area: the LI row's jurisdiction is CH, so the sale is domestic even if the row is flagged.
    const ch = [row({ country: "CH", category: "*", rate: "8.1", flags: PhisTaxRateFlag.ReverseChargeEligible }),
      row({ country: "LI", category: "*", rate: "8.1", jurisdiction: "CH", flags: PhisTaxRateFlag.ReverseChargeEligible })];
    const liechtenstein = calculatePhisTaxWithRates({ lines, basis: "net", country: "LI", region: null, date: "2026-06-01", rows: ch, homeCountry: "CH", reverseChargeCountry: "LI" });
    expect(liechtenstein.lines[0]).toMatchObject({ taxMinor: "810", rate: "8.1", jurisdiction: "CH", taxability: "taxable" });
    // A business of another VAT area is reverse-charged as before.
    const abroad = [...ch, row({ country: "DE", category: "*", rate: "19", flags: PhisTaxRateFlag.ReverseChargeEligible })];
    const german = calculatePhisTaxWithRates({ lines, basis: "net", country: "DE", region: null, date: "2026-06-01", rows: abroad, homeCountry: "CH", reverseChargeCountry: "DE" });
    expect(german.lines[0]).toMatchObject({ taxMinor: "0", rate: "0", jurisdiction: "DE", taxability: "reverse-charge" });
  });

  it("reverse-charges a business of another member state whose id passed, and lowers a gross line by its tax share", () => {
    const rows = [row({ country: "FR", category: "digital-goods", rate: "20", flags: PhisTaxRateFlag.ReverseChargeEligible }),
      row({ country: "DE", category: "digital-goods", rate: "19", flags: PhisTaxRateFlag.ReverseChargeEligible })];
    const lines = phisTaxEngineLines({ lineItems: [line("app", 1, "12000", "digital-goods")], shipping: null, discounts: [] });
    const french = calculatePhisTaxWithRates({ lines, basis: "final", country: "FR", region: null, date: "2026-06-01", rows, homeCountry: "DE", reverseChargeCountry: "FR" });
    expect(french.lines[0]).toEqual({ reference: "app", taxCategory: "digital-goods", amountMinor: "10000", taxMinor: "0", rate: "0", jurisdiction: "FR", taxability: "reverse-charge" });
    const totals = composePhisTaxTotals(french.lines, "final", () => "VAT");
    expect(totals.flags).toBe(PhisTaxCalculationFlag.ReverseCharge);
    expect(totals.additions).toEqual([]);
    // A domestic business pays the tax; so does one whose id did not pass.
    expect(calculatePhisTaxWithRates({ lines, basis: "final", country: "DE", region: null, date: "2026-06-01", rows, homeCountry: "DE", reverseChargeCountry: "DE" })
      .lines[0]!.taxability).toBe("taxable");
    expect(calculatePhisTaxWithRates({ lines, basis: "final", country: "FR", region: null, date: "2026-06-01", rows, homeCountry: "DE", reverseChargeCountry: null })
      .lines[0]!.taxMinor).toBe("2000");
  });
});

describe("a reversal's split", () => {
  const sale = [
    { reference: "a", taxCategory: "general" as const, amountMinor: "9000", taxMinor: "674", rate: "8.1", jurisdiction: "CH", taxability: "taxable" as const },
    { reference: "b", taxCategory: "general" as const, amountMinor: "0", taxMinor: "0", rate: "8.1", jurisdiction: "CH", taxability: "taxable" as const },
  ];

  it("splits money back in the line's proportion and gives the last reversal the exact remainder (final)", () => {
    const first = splitPhisTaxReversal(sale, "final", new Map(), [{ reference: "a", minor: "4500" }]);
    expect(first).toEqual([{ ...sale[0], amountMinor: "4500", taxMinor: "337" }]);
    const rest = splitPhisTaxReversal(sale, "final", new Map([["a", { amount: n(4500), tax: n(337) }]]), "all");
    expect(rest).toEqual([{ ...sale[0], amountMinor: "4500", taxMinor: "337" }]);
    expect(() => splitPhisTaxReversal(sale, "final", new Map([["a", { amount: n(9000), tax: n(674) }]]), "all"))
      .toThrow(expect.objectContaining({ code: "reversal_exceeds" }) as unknown as Error);
    expect(() => splitPhisTaxReversal(sale, "final", new Map(), [{ reference: "a", minor: "9001" }]))
      .toThrow(expect.objectContaining({ code: "reversal_exceeds" }) as unknown as Error);
    expect(() => splitPhisTaxReversal(sale, "final", new Map(), [{ reference: "nope", minor: "1" }]))
      .toThrow(expect.objectContaining({ code: "invalid_input" }) as unknown as Error);
  });

  it("counts the tax inside what is paid back under net", () => {
    const net = [{ ...sale[0]!, taxMinor: "729" }];
    const first = splitPhisTaxReversal(net, "net", new Map(), [{ reference: "a", minor: "5000" }]);
    expect(first[0]).toMatchObject({ amountMinor: "4625", taxMinor: "375" });
    const rest = splitPhisTaxReversal(net, "net", new Map([["a", { amount: n(4625), tax: n(375) }]]), [{ reference: "a", minor: "4729" }]);
    expect(rest[0]).toMatchObject({ amountMinor: "4375", taxMinor: "354" });
  });
});
