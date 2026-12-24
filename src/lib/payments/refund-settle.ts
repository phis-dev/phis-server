import type { Pool } from "pg";
import type { PhisTaxTransaction } from "@phis/contracts/taxes";
import { listPhisPaymentRefunds, readPhisPayment, writePhisPayment, writePhisPaymentRefund } from "../../db/payments.mts";
import { isPhisPaymentRecordTaskRunning } from "../../db/payment-records.mts";
import { listPhisTaxOperationsByKeyPrefix, readPhisTaxTransaction } from "../../db/tax-ledger.mts";
import { withPoolTransaction } from "../db-transaction.ts";
import { formatPhisTaxMinor } from "../taxes/report.ts";
import { openPhisFailedRefunds } from "./refunds.ts";
import type { PhisStoredPaymentRefund } from "./types.ts";

/**
 * `phis payment refund settle`: Accounting states that refunds made at the Provider, or recorded as paid outside
 * it, made a failed one good, where Core could not tell by itself (PAYMENTS.md section 5). Each named refund gets `replacesId`; the consumer is told
 * by `payment.changed`. Core records at most the reversals it records anyway and takes none back: where one is
 * surplus, or the amounts differ, the answer says what Accounting books by hand.
 */

export type PhisRefundSettleTax = { id: string; tax: string; total: string };
export type PhisRefundSettleSide = { id: string; minor: string; succeededAt: string | null; reversal: PhisRefundSettleTax | null };
export type PhisRefundSettlement = {
  paymentId: string; reference: string; consumerAddonId: string; currency: string; taxHandling: string;
  failed: PhisRefundSettleSide; by: PhisRefundSettleSide[];
  /** The named refunds together less the failed one, in minor units; "0" where they match. */
  differenceMinor: string;
  amountsDiffer: boolean;
  /** What Accounting books by hand; empty where the books are right as Core keeps them. */
  byHand: string[];
  applied: boolean;
};

export async function settlePhisPaymentRefund(pool: Pool, input: {
  siteId: number; paymentId: string; failedId: string; byIds: readonly string[]; apply: boolean; acceptDifference: boolean;
}): Promise<PhisRefundSettlement> {
  if (input.byIds.length === 0 || new Set(input.byIds).size !== input.byIds.length) throw new Error("--by names one or more refunds, each once.");
  return withPoolTransaction(pool, async db => {
    const payment = await readPhisPayment(db, input.siteId, input.paymentId, null, true);
    if (!payment) throw new Error("No such payment of this Site.");
    const refunds = await listPhisPaymentRefunds(db, payment.record.id);
    const open = openPhisFailedRefunds(refunds);
    const failed = refunds.find(entry => entry.record.id === input.failedId);
    if (!failed || !open.some(record => record.id === failed.record.id)) {
      throw new Error(`--refund is not a failed refund of this payment that is still to be made good. Open: ${open.map(record => record.id).join(", ") || "none"}.`);
    }
    const by = input.byIds.map(id => {
      const found = refunds.find(entry => entry.record.id === id);
      if (!found) throw new Error(`Refund ${id} is not one of this payment.`);
      if (found.operationId !== null && found.record.recorded === null) {
        throw new Error(`Refund ${id} was asked for through PhiS; only one made at the Provider or recorded as paid outside it can be named.`);
      }
      if (found.record.status !== "succeeded") throw new Error(`Refund ${id} is ${found.record.status}, not succeeded.`);
      if (found.record.replacesId !== null) throw new Error(`Refund ${id} makes another refund good already (${found.record.replacesId}).`);
      return found;
    });
    const taxOf = async (id: string | null) => {
      const stored = id === null ? null : await readPhisTaxTransaction(db, input.siteId, id, payment.consumerAddonId);
      return stored ? stored.record : null;
    };
    const stated = payment.record.pricing.tax === "stated";
    if (stated) {
      // A reversal being recorded this moment would be recorded beside the one the link carries over.
      for (const entry of by.filter(refund => refund.record.taxTransactionId === null)) {
        const running = await isPhisPaymentRecordTaskRunning(db, payment.record.id, entry.record.id, "tax");
        const operations = await listPhisTaxOperationsByKeyPrefix(db, { siteId: input.siteId, consumerAddonId: payment.consumerAddonId }, "reverse", `phis:refund:${entry.record.id}:`);
        if (running || operations.some(operation => operation.state === "pending" || operation.state === "indeterminate")) {
          throw new Error(`The tax reversal of refund ${entry.record.id} is being recorded; try again once it is (phis tax recordings).`);
        }
      }
    }
    // The reversal of the failed refund's claim: its own, or that of a replacement that failed in turn or the refund it replaced.
    let held: string | null = failed.record.taxTransactionId;
    for (let current: PhisStoredPaymentRefund | undefined = failed; held === null && current?.record.replacesId;) {
      current = refunds.find(entry => entry.record.id === current!.record.replacesId);
      held = current?.record.taxTransactionId ?? null;
    }
    const reversal = await taxOf(held);
    const side = async (entry: PhisStoredPaymentRefund, transaction: PhisTaxTransaction | null): Promise<PhisRefundSettleSide> => ({
      id: entry.record.id, minor: entry.record.amount.minor, succeededAt: entry.record.succeededAt,
      reversal: transaction ? { id: transaction.id, tax: transaction.tax.minor, total: transaction.total.minor } : null,
    });
    const sides: PhisRefundSettleSide[] = [];
    for (const entry of by) sides.push(await side(entry, entry.record.taxTransactionId === held ? null : await taxOf(entry.record.taxTransactionId)));
    const difference = sides.reduce((sum, entry) => sum + BigInt(entry.minor), BigInt(0)) - BigInt(failed.record.amount.minor);
    const currency = payment.record.amount.currency;
    const money = (minor: bigint | string) => `${currency} ${formatPhisTaxMinor(minor.toString(), currency)}`;
    const byHand: string[] = [];
    if (reversal && sides.some(entry => entry.reversal)) {
      byHand.push(`Tax reversal ${reversal.id} (total ${money(reversal.total.minor)}, tax ${money(reversal.tax.minor)}) of the failed refund is surplus: `
        + "the refunds named record reversals of their own, and Core takes no refund's reversal back. Book it back by hand.");
    } else if (reversal && difference !== BigInt(0)) {
      byHand.push(difference < BigInt(0)
        ? `Tax reversal ${reversal.id} covers ${money(failed.record.amount.minor)}, ${money(-difference)} more than was returned. Book the tax of that back by hand.`
        : `Tax reversal ${reversal.id} covers ${money(failed.record.amount.minor)}; the ${money(difference)} returned beyond it has no reversal. Book its tax by hand.`);
    }
    if (input.apply) {
      if (difference !== BigInt(0) && !input.acceptDifference) {
        throw new Error(`The refunds named differ from the failed one by ${money(difference)}; name --accept-difference to settle it anyway.`);
      }
      for (const entry of by) {
        entry.record.replacesId = failed.record.id;
        await writePhisPaymentRefund(db, entry);
      }
      payment.record.version += 1;
      await writePhisPayment(db, payment, { operationId: null, refundId: failed.record.id }, { keepLease: true });
    }
    return {
      paymentId: payment.record.id, reference: payment.record.reference, consumerAddonId: payment.consumerAddonId, currency,
      taxHandling: payment.record.pricing.tax, failed: await side(failed, reversal), by: sides,
      differenceMinor: difference.toString(), amountsDiffer: difference !== BigInt(0), byHand, applied: input.apply,
    };
  });
}
