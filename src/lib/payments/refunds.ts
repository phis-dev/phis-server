import type { PhisStoredPaymentRefund } from "./types.ts";

/**
 * A payment's refunds as claims (PAYMENTS.md section 5): a refund and those that replace it (`replacesId`, set by
 * `replaces`, by Core's takeover of a refund made at the Provider, or by `phis payment refund settle`) are one
 * claim on one amount of money. Under every tax handling.
 */

type RefundRecord = PhisStoredPaymentRefund["record"];

/** The claims of a payment by the id of their first refund, each oldest first. */
export function phisPaymentRefundChains(refunds: readonly PhisStoredPaymentRefund[]): Map<string, RefundRecord[]> {
  const byId = new Map(refunds.map(refund => [refund.record.id, refund.record]));
  const chains = new Map<string, RefundRecord[]>();
  for (const { record } of refunds) {
    let first = record;
    while (first.replacesId !== null && byId.has(first.replacesId)) first = byId.get(first.replacesId)!;
    chains.set(first.id, [...(chains.get(first.id) ?? []), record]);
  }
  return chains;
}

/** Whether a claim is paid or being paid: one of its refunds is pending or succeeded. */
export function isPhisRefundClaimLive(chain: readonly RefundRecord[]): boolean {
  return chain.some(refund => refund.status === "pending" || refund.status === "succeeded");
}

/**
 * The refunds that had succeeded, failed afterwards and are not made good, oldest first, one per claim and each as
 * the refund a new one names in `replaces`: whatever the tax handling and whether or not a reversal was recorded.
 */
export function openPhisFailedRefunds(refunds: readonly PhisStoredPaymentRefund[]): RefundRecord[] {
  return [...phisPaymentRefundChains(refunds).values()].flatMap(chain => isPhisRefundClaimLive(chain) ? []
    // The newest that had succeeded: what `replaces` takes, and the recorder follows down to the reversal.
    : chain.filter(refund => refund.status === "failed" && refund.succeededAt !== null).slice(-1));
}
