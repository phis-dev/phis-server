import "server-only";

import type { PhisBillingDocument } from "@phis/contracts/billing";
import type { PhisPaymentTaxCategory } from "@phis/contracts/payments";
import type { PhisTaxCalculationLine } from "@phis/contracts/taxes";

import { findPhisTaxOperation, readPhisTaxCalculation, readPhisTaxTransaction } from "@/db/tax-ledger.mts";
import { getPool } from "@/lib/db";
import { PhisTaxEngine } from "@/lib/taxes/engine";
import { logPhisTaxProviderFailure, resolvePhisTaxProvider } from "@/lib/taxes/runtime";

/**
 * The tax of a reminder fee Core charges (owner, 2026-12-07; `PhisBillingDunningFlag.FeeTaxable`): calculated
 * and recorded by Core through its own tax logic -- the engine behind `taxes:v1` -- with the tax profile,
 * the customer, the destination's handling of a business tax id, the basis and the currency of the tax the
 * invoice recorded, under the grant of the consumer that recorded it (the reminder carries that consumer, so
 * the transaction is one of its sale's). The fee is one line of the invoice's dominant tax category: a fee
 * shares the fate of the supply it is charged for. Whatever the calculation answers -- taxable, zero-rated,
 * reverse charge, not registered -- is what the reminder prints; the transaction is the reminder's own, never
 * the invoice's.
 *
 * Recorded before the reminder is written (a tax service cannot be asked inside Core's transaction) and
 * idempotent per invoice and level, so a run that fails after recording, or the next day's run, takes the
 * same transaction again instead of recording twice.
 */

export const PHIS_BILLING_REMINDER_FEE_LINE = "reminder-fee";

export type PhisBillingFeeTax = {
  transactionId: string;
  /** The fee's line as calculated: its amount in the basis, its tax, rate, jurisdiction and taxability. */
  line: PhisTaxCalculationLine;
  basis: "final" | "net";
};

/**
 * Answers the fee's tax, or `null` where the invoice recorded no tax (no profile, buyer or destination to take):
 * the fee is then outside-scope. Throws where it cannot be told, and the reminder waits for the next run.
 */
export type PhisBillingFeeTaxer = (input: {
  siteId: number; siteKey: string; invoice: PhisBillingDocument; level: number; feeMinor: bigint; description: string; now: Date; signal: AbortSignal;
}) => Promise<PhisBillingFeeTax | null>;

function engineFor(siteId: number, siteKey: string, consumerAddonId: string, signal: AbortSignal, now?: Date) {
  const scope = { siteId, siteKey, consumerAddonId };
  return new PhisTaxEngine({
    pool: getPool(), scope, signal, providerFailed: logPhisTaxProviderFailure, resolveProvider: profile => resolvePhisTaxProvider(profile, siteKey),
    // Core asks no merchant action of a profile here.
    merchantAuthorized: async () => false,
    ...(now ? { now: () => now } : {}),
  });
}

const feeKey = (invoiceId: string, level: number) => `phis-dunning:${invoiceId}:${level}:fee-tax`;

export const recordPhisBillingFeeTax: PhisBillingFeeTaxer = async (input) => {
  const { invoice } = input;
  if (!invoice.taxTransactionId) return null;
  const sale = await readPhisTaxTransaction(getPool(), input.siteId, invoice.taxTransactionId, null);
  if (!sale || sale.record.kind !== "sale") throw new Error("The invoice's recorded tax is not a sale of this Site.");
  const consumerAddonId = sale.consumerAddonId;
  const scope = { siteId: input.siteId, consumerAddonId };
  const engine = engineFor(input.siteId, input.siteKey, consumerAddonId, input.signal, input.now);
  const answer = (transaction: { id: string; basis: "final" | "net"; lines: readonly PhisTaxCalculationLine[] }): PhisBillingFeeTax => {
    const line = transaction.lines.find(entry => entry.reference === PHIS_BILLING_REMINDER_FEE_LINE);
    if (!line || line.amountMinor !== input.feeMinor.toString()) {
      throw new Error("The reminder fee's recorded tax is for another amount than the level charges now; staff look at the settings.");
    }
    return { transactionId: transaction.id, line, basis: transaction.basis };
  };
  // Recorded before: the same transaction again.
  const recorded = await findPhisTaxOperation(getPool(), scope, "record", feeKey(invoice.id, input.level));
  if (recorded?.state === "succeeded") {
    const stored = await readPhisTaxTransaction(getPool(), input.siteId, recorded.transactionId, consumerAddonId);
    if (stored) return answer(stored.record);
  }
  const calculation = sale.record.calculationId ? await readPhisTaxCalculation(getPool(), input.siteId, sale.record.calculationId, consumerAddonId) : null;
  if (!calculation) throw new Error("The invoice's recorded tax names no calculation to take the buyer and destination from.");
  const request = calculation.request;
  // The invoice's dominant category: the line with the largest amount.
  const category = request.lineItems.reduce<{ category: PhisPaymentTaxCategory; minor: bigint } | null>((top, item) => {
    const minor = BigInt(item.unitMinor) * BigInt(Math.round(item.quantity));
    return top === null || minor > top.minor ? { category: item.taxCategory, minor } : top;
  }, null)?.category ?? "general";
  const calculated = await engine.calculate({
    profileKey: sale.record.profileKey, reference: sale.record.reference, currency: sale.record.currency, basis: sale.record.basis, taxDate: null,
    customer: request.customer, businessTaxIds: request.businessTaxIds,
    lineItems: [{ reference: PHIS_BILLING_REMINDER_FEE_LINE, description: input.description.slice(0, 200), quantity: 1, unitMinor: input.feeMinor.toString(),
      taxCategory: category, providerTaxCodes: null, product: null, payee: null }],
    shipping: null, discounts: [], evidence: request.evidence,
  });
  const transaction = await engine.record({ calculationId: calculated.id, idempotencyKey: feeKey(invoice.id, input.level), postedAt: input.now.toISOString() });
  return answer(transaction);
};

/**
 * Reverses the recorded tax of a Core reminder's fee, as far as the fee is not paid: all of it where nothing
 * is, else the unpaid part of the fee (settlements count against the fee first, the interest after). For a
 * reminder written off by staff, or withdrawn; idempotent per reminder. Nothing where it recorded none.
 */
export async function reversePhisBillingReminderTax(input: { siteId: number; siteKey: string; reminder: PhisBillingDocument; signal: AbortSignal }) {
  const { reminder } = input;
  if (!reminder.taxTransactionId) return null;
  const sale = await readPhisTaxTransaction(getPool(), input.siteId, reminder.taxTransactionId, null);
  if (!sale || sale.record.kind !== "sale") return null;
  const fee = sale.record.lines.find(line => line.reference === PHIS_BILLING_REMINDER_FEE_LINE);
  if (!fee) return null;
  const paid = reminder.status === "voided" ? BigInt(0) : reminder.settlements.reduce((sum, entry) => sum + BigInt(entry.minor), BigInt(0));
  const feeAmount = BigInt(fee.amountMinor);
  // What is paid of the reminder's total, set against the fee's amount as printed (its basis): the fee first.
  const feeTotal = sale.record.basis === "final" ? feeAmount : feeAmount + BigInt(fee.taxMinor);
  const paidOfFee = paid >= feeTotal ? feeAmount : (feeAmount * paid) / (feeTotal === BigInt(0) ? BigInt(1) : feeTotal);
  const unpaid = feeAmount - paidOfFee;
  if (unpaid <= BigInt(0)) return null;
  const engine = engineFor(input.siteId, input.siteKey, sale.consumerAddonId, input.signal);
  return engine.reverse({
    transactionId: sale.record.id, idempotencyKey: `phis-dunning-reverse:${reminder.id}`, reference: reminder.number ?? reminder.id,
    lines: unpaid === feeAmount ? "all" : [{ reference: PHIS_BILLING_REMINDER_FEE_LINE, minor: unpaid.toString() }],
  });
}
