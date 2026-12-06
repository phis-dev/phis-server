/**
 * The integer arithmetic of `taxes:v1` (TAXES.md section 6): minor units as BigInt, rates as thousandths of a
 * percent ("8.1" = 8100), one rounding rule (half up), and one way to spread an amount over lines (largest
 * remainder), so that parts always add up to their whole. No float ever enters it.
 */

const RATE = /^(0|[1-9][0-9]{0,2})(\.[0-9]{1,3})?$/;
/** 100 % in thousandths. */
export const PHIS_TAX_RATE_SCALE = 100_000;

/** A rate string ("8.1", "19", "0") as thousandths of a percent; `null` where it is not one (at most three decimals, at most 100). */
export function parsePhisTaxRate(value: unknown): number | null {
  if (typeof value !== "string" || !RATE.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const milli = Number(whole) * 1000 + Number(fraction.padEnd(3, "0"));
  return milli <= PHIS_TAX_RATE_SCALE ? milli : null;
}

/** Thousandths of a percent as the display string: no trailing zeros, no trailing point (8100 -> "8.1"). */
export function formatPhisTaxRate(milli: number): string {
  const whole = Math.trunc(milli / 1000);
  const fraction = String(milli % 1000).padStart(3, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

/** `numerator / denominator` rounded half up, for non-negative integers and a positive denominator. */
export function divideHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (numerator < BigInt(0) || denominator <= BigInt(0)) throw new RangeError("divideHalfUp takes a non-negative numerator and a positive denominator.");
  return (BigInt(2) * numerator + denominator) / (BigInt(2) * denominator);
}

/**
 * `total` spread over `weights` in proportion, each share rounded down and the units left over handed one each
 * to the largest remainders (the earlier line first where two are equal), so the shares add up to `total`
 * exactly. All weights zero: everything to nobody, which only a zero total may ask.
 */
export function spreadPhisTaxAmount(total: bigint, weights: readonly bigint[]): bigint[] {
  const sum = weights.reduce((a, b) => a + b, BigInt(0));
  if (total === BigInt(0)) return weights.map(() => BigInt(0));
  if (sum <= BigInt(0) || total < BigInt(0)) throw new RangeError("Nothing to spread over.");
  const shares = weights.map(weight => (total * weight) / sum);
  const remainders = weights.map((weight, index) => ({ index, remainder: (total * weight) % sum }));
  let left = total - shares.reduce((a, b) => a + b, BigInt(0));
  remainders.sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (const { index } of remainders) {
    if (left === BigInt(0)) break;
    shares[index]! += BigInt(1);
    left -= BigInt(1);
  }
  return shares;
}

/**
 * The tax of one group of lines at one rate: under `final` the amount holds it (`gross x rate / (100 + rate)`),
 * under `net` it comes on top (`net x rate / 100`); rounded half up to the minor unit.
 */
export function phisTaxOfAmount(amount: bigint, rateMilli: number, basis: "final" | "net"): bigint {
  if (rateMilli === 0) return BigInt(0);
  const rate = BigInt(rateMilli);
  return basis === "final"
    ? divideHalfUp(amount * rate, BigInt(PHIS_TAX_RATE_SCALE) + rate)
    : divideHalfUp(amount * rate, BigInt(PHIS_TAX_RATE_SCALE));
}
