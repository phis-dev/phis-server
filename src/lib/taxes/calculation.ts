import type { PhisPaymentAddition, PhisPaymentPricingBasis, PhisPaymentTaxCategory } from "@phis/contracts/payments";
import { PhisPaymentAdditionFlag } from "@phis/contracts/payments";
import { PhisTaxCalculationFlag, PhisTaxRateFlag, type PhisTaxCalculationLine, type PhisTaxRate } from "@phis/contracts/taxes";
import { formatPhisTaxRate, parsePhisTaxRate, phisTaxOfAmount, spreadPhisTaxAmount } from "./arithmetic.ts";
import { PhisTaxError, type PhisTaxNormalizedCalculateInput } from "./validation.ts";

/**
 * The parts of a calculation every engine shares (TAXES.md sections 6 and 7): the lines after Core spread the
 * discounts, the composition of additions and totals from taxed lines, the rates engine's lookup and
 * arithmetic, and the split of a reversal. Pure: no database, no clock.
 */

/** One line as an engine is asked to tax it: the discounted amount in the calculation's basis. */
export type PhisTaxEngineLine = {
  reference: string;
  quantity: number;
  taxCategory: PhisPaymentTaxCategory;
  providerTaxCodes: Readonly<Record<string, string>> | null;
  amountMinor: string;
};

/**
 * The lines an engine taxes: every line item at `quantity x unitMinor`, then shipping as a line of its own
 * (`shipping`), with the stated discounts taken off in proportion to their amounts (largest remainder), so
 * every engine taxes the same discounted amounts. A discount naming its `lines` is spread over these alone,
 * those first and in the order stated, and refused where it is more than what is left of them; the others
 * are then spread together over every line and the shipping.
 */
export function phisTaxEngineLines(input: Pick<PhisTaxNormalizedCalculateInput, "lineItems" | "shipping" | "discounts">): PhisTaxEngineLine[] {
  const lines: PhisTaxEngineLine[] = input.lineItems.map(line => ({
    reference: line.reference, quantity: line.quantity, taxCategory: line.taxCategory, providerTaxCodes: line.providerTaxCodes,
    amountMinor: (BigInt(line.quantity) * BigInt(line.unitMinor)).toString(),
  }));
  if (input.shipping) lines.push({ reference: "shipping", quantity: 1, taxCategory: "shipping", providerTaxCodes: null, amountMinor: input.shipping.minor });
  const left = lines.map(line => BigInt(line.amountMinor));
  const take = (total: bigint, over: readonly number[]) => {
    const shares = spreadPhisTaxAmount(total, over.map(index => left[index]!));
    over.forEach((index, position) => { left[index]! -= shares[position]!; });
  };
  let general = BigInt(0);
  for (const discount of input.discounts) {
    if (discount.lines === undefined) { general += BigInt(discount.minor); continue; }
    const named = new Set(discount.lines);
    const over = lines.flatMap((line, index) => (named.has(line.reference) ? [index] : []));
    if (BigInt(discount.minor) > over.reduce((sum, index) => sum + left[index]!, BigInt(0))) {
      throw new PhisTaxError("invalid_input", `The discount ${discount.reference} is more than the lines it names cost.`);
    }
    take(BigInt(discount.minor), over);
  }
  if (general > BigInt(0)) take(general, lines.map((_, index) => index));
  return lines.map((line, index) => ({ ...line, amountMinor: left[index]!.toString() }));
}

/**
 * Additions and totals of taxed lines: one `tax` addition per jurisdiction and rate of the `taxable` lines,
 * in the order they first appear (`collectedBy: "merchant"`, `Inclusive` under `final`); `base` the lines'
 * sum, `tax` the additions' sum, `total` the base under `final` and base plus tax under `net`.
 */
export function composePhisTaxTotals(lines: readonly PhisTaxCalculationLine[], basis: PhisPaymentPricingBasis, labelOf: (line: PhisTaxCalculationLine) => string) {
  const groups = new Map<string, PhisPaymentAddition>();
  let base = BigInt(0);
  let tax = BigInt(0);
  let flags = 0;
  for (const line of lines) {
    base += BigInt(line.amountMinor);
    if (line.taxability === "reverse-charge") flags |= PhisTaxCalculationFlag.ReverseCharge;
    if (line.taxability === "not-registered") flags |= PhisTaxCalculationFlag.NotRegistered;
    if (line.taxability !== "taxable") continue;
    tax += BigInt(line.taxMinor);
    const key = `${line.jurisdiction ?? ""}|${line.rate ?? ""}`;
    const group = groups.get(key);
    if (group) group.minor = (BigInt(group.minor) + BigInt(line.taxMinor)).toString();
    else groups.set(key, { kind: "tax", minor: line.taxMinor, label: labelOf(line), flags: basis === "final" ? PhisPaymentAdditionFlag.Inclusive : 0,
      rate: line.rate, jurisdiction: line.jurisdiction, collectedBy: "merchant", code: null });
  }
  return { additions: [...groups.values()], base, tax, total: basis === "final" ? base : base + tax, flags };
}

/** A row of a rates profile as the engine reads it: the contract's row and the rate in thousandths. */
export type PhisTaxRateRow = PhisTaxRate & { rateMilli: number };

const valid = (row: Pick<PhisTaxRateRow, "validFrom" | "validTo">, date: string) => row.validFrom <= date && (row.validTo === null || row.validTo >= date);

/**
 * The row the lookup takes for one line on a date (TAXES.md section 6), most specific first: country and
 * region with the category, country with the category, country with `*`, `*` with the category, `*` with
 * `*`. `null` where none is valid that day -- a refusal (`no_rate`), never a silent zero.
 */
export function lookupPhisTaxRate<T extends PhisTaxRateRow>(rows: readonly T[], country: string, region: string | null, category: PhisPaymentTaxCategory, date: string): T | null {
  const candidates: [string, string | null, string][] = [
    ...(region ? [[country, region, category] as [string, string | null, string]] : []),
    [country, null, category], [country, null, "*"], ["*", null, category], ["*", null, "*"],
  ];
  for (const [c, r, k] of candidates) {
    const row = rows.find(entry => entry.country === c && entry.region === r && entry.category === k && valid(entry, date));
    if (row) return row;
  }
  return null;
}

export type PhisTaxRatesOutcome = {
  lines: PhisTaxCalculationLine[];
  /** Per line, the row it took. */
  rows: PhisTaxRateRow[];
};

/**
 * The rates engine: per line the row of the lookup, then reverse charge per line (the row is
 * `ReverseChargeEligible`, the tax id passed for the customer's country, and the row's jurisdiction -- the VAT area
 * that taxes the sale -- is not the seller's home: a customer whose country the home jurisdiction's rows cover,
 * such as LI under CH, is domestic),
 * then the tax per jurisdiction-and-rate group of the `taxable` lines, spread back over the group's lines by
 * largest remainder. A reverse-charged line under `final` costs its gross less the tax share it would have
 * carried.
 */
export function calculatePhisTaxWithRates(input: {
  lines: readonly PhisTaxEngineLine[];
  basis: PhisPaymentPricingBasis;
  country: string;
  region: string | null;
  date: string;
  rows: readonly PhisTaxRateRow[];
  homeCountry: string;
  /** The country of a tax id that passed its check under `reverse-charge`; `null` where none did or `charge`. */
  reverseChargeCountry: string | null;
}): PhisTaxRatesOutcome {
  const taken = input.lines.map(line => {
    const row = lookupPhisTaxRate(input.rows, input.country, input.region, line.taxCategory, input.date);
    if (!row) throw new PhisTaxError("no_rate", `No rate row of this profile applies to ${line.taxCategory} in ${input.country} on ${input.date}.`);
    return row;
  });
  const lines: PhisTaxCalculationLine[] = input.lines.map((line, index) => {
    const row = taken[index]!;
    const reverse = row.taxability === "taxable" && (row.flags & PhisTaxRateFlag.ReverseChargeEligible) !== 0 && input.reverseChargeCountry !== null
      && input.reverseChargeCountry === input.country && row.jurisdiction !== input.homeCountry;
    if (reverse) {
      const amount = BigInt(line.amountMinor);
      const reduced = input.basis === "final" ? amount - phisTaxOfAmount(amount, row.rateMilli, "final") : amount;
      return { reference: line.reference, taxCategory: line.taxCategory, amountMinor: reduced.toString(), taxMinor: "0", rate: "0",
        jurisdiction: input.country, taxability: "reverse-charge" };
    }
    return { reference: line.reference, taxCategory: line.taxCategory, amountMinor: line.amountMinor, taxMinor: "0",
      rate: formatPhisTaxRate(row.rateMilli), jurisdiction: row.jurisdiction, taxability: row.taxability };
  });
  const groups = new Map<string, number[]>();
  lines.forEach((line, index) => {
    if (line.taxability !== "taxable" || taken[index]!.rateMilli === 0) return;
    const key = `${line.jurisdiction}|${taken[index]!.rateMilli}`;
    groups.set(key, [...(groups.get(key) ?? []), index]);
  });
  for (const members of groups.values()) {
    const amounts = members.map(index => BigInt(lines[index]!.amountMinor));
    const total = amounts.reduce((a, b) => a + b, BigInt(0));
    const tax = phisTaxOfAmount(total, taken[members[0]!]!.rateMilli, input.basis);
    const shares = spreadPhisTaxAmount(tax, amounts);
    members.forEach((index, position) => { lines[index] = { ...lines[index]!, taxMinor: shares[position]!.toString() }; });
  }
  return { lines, rows: taken };
}

/** What a line of a sale has given back so far, over every reversal recorded or still open. */
export type PhisTaxReversed = ReadonlyMap<string, { amount: bigint; tax: bigint }>;

/**
 * A reversal's lines (TAXES.md 7.3). A line names what the customer gets back for it, tax included; Core
 * splits it into base and tax in the proportion of the original line (half up), and the reversal that
 * empties a line takes its exact remainder, so a line never goes past zero and its reversals add up to it.
 * `all` takes what is left of every line. Never recalculated with today's rates: rate, jurisdiction and
 * taxability are the sale's.
 */
export function splitPhisTaxReversal(
  sale: readonly PhisTaxCalculationLine[], basis: PhisPaymentPricingBasis, reversed: PhisTaxReversed, asked: "all" | readonly { reference: string; minor: string }[],
): PhisTaxCalculationLine[] {
  const paidOf = (amount: bigint, tax: bigint) => (basis === "final" ? amount : amount + tax);
  const left = (line: PhisTaxCalculationLine) => {
    const done = reversed.get(line.reference) ?? { amount: BigInt(0), tax: BigInt(0) };
    return { amount: BigInt(line.amountMinor) - done.amount, tax: BigInt(line.taxMinor) - done.tax };
  };
  const copy = (line: PhisTaxCalculationLine, amount: bigint, tax: bigint): PhisTaxCalculationLine => ({
    reference: line.reference, taxCategory: line.taxCategory, amountMinor: amount.toString(), taxMinor: tax.toString(),
    rate: line.rate, jurisdiction: line.jurisdiction, taxability: line.taxability,
  });
  if (asked === "all") {
    const lines = sale.flatMap(line => {
      const rest = left(line);
      return paidOf(rest.amount, rest.tax) > BigInt(0) ? [copy(line, rest.amount, rest.tax)] : [];
    });
    if (lines.length === 0) throw new PhisTaxError("reversal_exceeds", "Nothing of this sale is left to reverse.");
    return lines;
  }
  const seen = new Set<string>();
  return asked.map(entry => {
    const line = sale.find(candidate => candidate.reference === entry.reference);
    if (!line || seen.has(entry.reference)) throw new PhisTaxError("invalid_input", "A reversal line names a line of the sale, each once.");
    seen.add(entry.reference);
    const minor = BigInt(entry.minor);
    const rest = left(line);
    const restPaid = paidOf(rest.amount, rest.tax);
    if (minor > restPaid) throw new PhisTaxError("reversal_exceeds", `The reversal would take line ${entry.reference} past zero.`);
    if (minor === restPaid) return copy(line, rest.amount, rest.tax);
    const paid = paidOf(BigInt(line.amountMinor), BigInt(line.taxMinor));
    let tax = paid === BigInt(0) ? BigInt(0) : (BigInt(2) * minor * BigInt(line.taxMinor) + paid) / (BigInt(2) * paid);
    if (tax > rest.tax) tax = rest.tax;
    let amount = basis === "final" ? minor : minor - tax;
    if (amount > rest.amount) { amount = rest.amount; tax = minor - amount; }
    return copy(line, amount, tax);
  });
}

/**
 * A refund's money over what is left of a sale's lines (design/TAXES.md section 11: "absent means in proportion
 * to the refunded money over the lines"): `minor` spread by largest remainder in proportion to what each line
 * still holds, tax included, as the line amounts `splitPhisTaxReversal` takes. A refund of everything left, or
 * more (a credit note without money back took part of it), is `all`.
 */
export function phisTaxProportionalReversal(
  sale: readonly PhisTaxCalculationLine[], basis: PhisPaymentPricingBasis, reversed: PhisTaxReversed, minor: bigint,
): "all" | { reference: string; minor: string }[] {
  const left = sale.map(line => {
    const done = reversed.get(line.reference) ?? { amount: BigInt(0), tax: BigInt(0) };
    const amount = BigInt(line.amountMinor) - done.amount;
    const tax = BigInt(line.taxMinor) - done.tax;
    return basis === "final" ? amount : amount + tax;
  });
  const total = left.reduce((sum, value) => sum + value, BigInt(0));
  if (minor >= total) return "all";
  const shares = spreadPhisTaxAmount(minor, left);
  return sale.flatMap((line, index) => (shares[index]! > BigInt(0) ? [{ reference: line.reference, minor: shares[index]!.toString() }] : []));
}

/** The rate a line carries, in thousandths, for the ledger; `null` where it carries none. */
export function phisTaxLineRateMilli(line: PhisTaxCalculationLine): number | null {
  return line.rate === null ? null : parsePhisTaxRate(line.rate);
}
