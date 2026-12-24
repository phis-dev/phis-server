import { PHIS_PAYMENT_CURRENCY_EXPONENTS } from "@phis/contracts/payments";
import type { PhisTaxReportSum } from "../../db/tax-ledger.mts";
import { formatPhisTaxRate } from "./arithmetic.ts";

/**
 * The Accounting report (TAXES.md section 14, owner decision 8): for a period, per profile, jurisdiction, rate
 * and currency, the taxable base and tax of sales (a reinstatement counts as one), of reversals and net; zero-rated, exempt, outside-scope,
 * reverse-charged and not-registered amounts apart (the Swiss return asks for them apart, the OSS return per
 * member state and rate, and "not collected" is what a seller watches against a threshold). Amounts stay in
 * the currency of the sale; converting for a return is the accountant's.
 */

type Pair = { baseMinor: string; taxMinor: string };
export type PhisTaxReportRow = {
  profileKey: string;
  jurisdiction: string | null;
  /** Display rate of the taxable lines ("8.1"); `null` for the rows of the other taxabilities. */
  rate: string | null;
  currency: string;
  taxability: "taxable" | "zero-rated" | "exempt" | "outside-scope" | "reverse-charge" | "not-registered";
  sales: Pair;
  reversals: Pair;
  net: Pair;
  lines: number;
};

export function buildPhisTaxReport(sums: readonly PhisTaxReportSum[]): PhisTaxReportRow[] {
  const rows = new Map<string, PhisTaxReportRow>();
  for (const sum of sums) {
    const taxable = sum.taxability === "taxable";
    const rate = taxable && sum.rateMilli !== null ? formatPhisTaxRate(sum.rateMilli) : null;
    const key = [sum.profileKey, sum.jurisdiction ?? "", rate ?? "", sum.currency, sum.taxability].join("|");
    const row = rows.get(key) ?? { profileKey: sum.profileKey, jurisdiction: sum.jurisdiction, rate, currency: sum.currency,
      taxability: sum.taxability as PhisTaxReportRow["taxability"], sales: { baseMinor: "0", taxMinor: "0" }, reversals: { baseMinor: "0", taxMinor: "0" },
      net: { baseMinor: "0", taxMinor: "0" }, lines: 0 };
    const side = sum.kind === "reversal" ? row.reversals : row.sales;
    side.baseMinor = (BigInt(side.baseMinor) + BigInt(sum.baseMinor)).toString();
    side.taxMinor = (BigInt(side.taxMinor) + BigInt(sum.taxMinor)).toString();
    row.net = { baseMinor: (BigInt(row.sales.baseMinor) - BigInt(row.reversals.baseMinor)).toString(),
      taxMinor: (BigInt(row.sales.taxMinor) - BigInt(row.reversals.taxMinor)).toString() };
    row.lines += sum.lines;
    rows.set(key, row);
  }
  return [...rows.values()];
}

/** A minor amount as a decimal of its currency ("-1234" CHF -> "-12.34"). */
export function formatPhisTaxMinor(minor: string, currency: string): string {
  const exponent = PHIS_PAYMENT_CURRENCY_EXPONENTS[currency] ?? 2;
  const negative = minor.startsWith("-");
  const digits = (negative ? minor.slice(1) : minor).padStart(exponent + 1, "0");
  const whole = exponent ? `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}` : digits;
  return negative ? `-${whole}` : whole;
}

/** The report as CSV, one line per row, amounts as decimals of their currency. */
export function phisTaxReportCsv(rows: readonly PhisTaxReportRow[]): string {
  const header = ["profile", "jurisdiction", "rate", "currency", "taxability", "sales_base", "sales_tax", "reversals_base", "reversals_tax", "net_base", "net_tax", "lines"];
  const quote = (value: string) => (/[",\n]/.test(value) ? `"${value.replace(/"/g, "\"\"")}"` : value);
  const lines = rows.map(row => [row.profileKey, row.jurisdiction ?? "", row.rate ?? "", row.currency, row.taxability,
    formatPhisTaxMinor(row.sales.baseMinor, row.currency), formatPhisTaxMinor(row.sales.taxMinor, row.currency),
    formatPhisTaxMinor(row.reversals.baseMinor, row.currency), formatPhisTaxMinor(row.reversals.taxMinor, row.currency),
    formatPhisTaxMinor(row.net.baseMinor, row.currency), formatPhisTaxMinor(row.net.taxMinor, row.currency), String(row.lines)].map(quote).join(","));
  return [header.join(","), ...lines].join("\n");
}
