import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import type {
  PhisPaymentAddition, PhisPaymentCustomerDetails, PhisPaymentMoney, PhisPaymentPricing, PhisPaymentPricingBasis, PhisPaymentStatedTaxes,
} from "@phis/contracts/payments";
import { PhisTaxCalculationFlag, type PhisTaxCalculation, type PhisTaxProviderV1, type PhisTaxTransaction } from "@phis/contracts/taxes";
import { PHIS_PAYMENT_REVERSE_CHARGE_DISCOUNT } from "../constants/payments.ts";
import { readPhisTaxGrant, readPhisTaxProfile } from "../../db/taxes.mts";
import { findPhisTaxRecordOperation, readPhisTaxCalculation } from "../../db/tax-ledger.mts";
import { listPhisPaymentOperations, listPhisPaymentRefunds, readPhisPayment, writePhisPayment, writePhisPaymentRefund } from "../../db/payments.mts";
import { PhisTaxEngine, type PhisTaxProviderFailure } from "../taxes/engine.ts";
import { PhisTaxError } from "../taxes/validation.ts";
import type { PhisTaxProfile } from "../taxes/types.ts";
import { PhisPaymentTaxRefusal, type PhisPaymentTaxRecorder } from "./records.ts";
import { readPhisPaymentRecordTaskState } from "../../db/payment-records.mts";
import { withPoolTransaction } from "../db-transaction.ts";
import { PhisPaymentError, requirePhisPaymentMinor, requirePhisPaymentReference } from "./validation.ts";
import type { PhisPaymentScope, PhisStoredPaymentOperation } from "./types.ts";

/**
 * A payment under `stated` (design/TAXES.md section 11; PAYMENTS.md section 12): the tax profile it names,
 * the calculation it states, the tax it hands the Provider, the refund's reversal, and the record task that
 * reports the tax at capture. The engine of `taxes:v1` does the arithmetic; this is where a payment meets it.
 */

type Db = Pick<PoolClient, "query">;
export type PhisStatedPricing = Extract<PhisPaymentPricing, { tax: "stated" }>;
export type PhisPaymentRefundTax = "all" | { reference: string; minor: string }[] | null;

/**
 * The tax profile a policy under `stated` names, as the consumer may use it: granted `calculate`, enabled,
 * offering the basis and what a tax id does, and -- for a tax service -- in the payment profile's mode, so a
 * test payment never records into a live service's account (TAXES.md N4).
 */
export async function requirePhisStatedTaxProfile(db: Db, scope: PhisPaymentScope, taxes: PhisPaymentStatedTaxes, basis: PhisPaymentPricingBasis,
  mode: "test" | "live"): Promise<PhisTaxProfile> {
  const profile = await readPhisTaxProfile(db, scope.siteId, taxes.profileKey);
  const grant = profile ? await readPhisTaxGrant(db, scope.siteId, profile.key, scope.consumerAddonId) : null;
  if (!profile || !grant?.operations.includes("calculate")) throw new PhisPaymentError("tax_unavailable", "The stated tax profile is not granted to this consumer with calculate.");
  if (!profile.enabled || profile.retired || !profile.features) throw new PhisPaymentError("tax_unavailable", "The stated tax profile is not enabled.");
  if (profile.providerAddonId !== null && profile.mode !== mode) throw new PhisPaymentError("tax_unavailable", "The tax service's profile and the payment profile differ in mode.");
  if (!profile.features.bases.includes(basis) || !profile.features.businessTaxIds.includes(taxes.businessTaxIds)) {
    throw new PhisPaymentError("invalid_input", "The stated tax profile does not calculate under this basis or tax id handling.");
  }
  return profile;
}

/**
 * The calculation a payment states, checked (`PhisPaymentStatedTaxes`): this consumer's, under the named
 * profile, still recordable (not expired, not recorded, of the tax service's current revision), made for
 * exactly these lines, shipping, discounts, basis, currency, customer and tax id handling, and `amount` its
 * `base`. A calculation another payment that may still capture states is refused when the payment is stored.
 */
export async function checkPhisStatedCalculation(db: Db, scope: PhisPaymentScope, input: {
  pricing: PhisStatedPricing; amount: PhisPaymentMoney; mode: "test" | "live"; now: Date;
}): Promise<PhisTaxCalculation> {
  const { pricing, amount } = input;
  const mismatch = (message: string) => new PhisPaymentError("tax_calculation_mismatch", message);
  const expired = (message: string) => new PhisPaymentError("tax_calculation_expired", message);
  if (pricing.taxes.calculationId === null) throw new PhisPaymentError("invalid_input", "A payment under stated names the calculation the customer was shown.");
  const profile = await requirePhisStatedTaxProfile(db, scope, pricing.taxes, pricing.basis, input.mode);
  const stored = await readPhisTaxCalculation(db, scope.siteId, pricing.taxes.calculationId, scope.consumerAddonId);
  if (!stored || stored.record.profileKey !== profile.key) throw mismatch("The stated calculation is not one of this consumer's under the stated tax profile.");
  if (profile.providerAddonId !== null && stored.profileRevision !== profile.revision) throw expired("The tax service's profile changed since the calculation.");
  if (Date.parse(stored.record.expiresAt) <= input.now.getTime()) throw expired("The stated calculation has expired.");
  if (await findPhisTaxRecordOperation(db, stored.record.id)) throw expired("The stated calculation is recorded already.");
  const asked = stored.request;
  // The reserved reverse-charge discount is no discount the calculation was asked for: it states the calculation's own reduction.
  const reverseCharge = pricing.discounts.find(discount => discount.reference === PHIS_PAYMENT_REVERSE_CHARGE_DISCOUNT) ?? null;
  const discounts = pricing.discounts.filter(discount => discount !== reverseCharge);
  if (asked.currency !== amount.currency || asked.basis !== pricing.basis || asked.businessTaxIds !== pricing.taxes.businessTaxIds
    || !isDeepStrictEqual(asked.lineItems, pricing.lineItems) || !isDeepStrictEqual(asked.shipping, pricing.shipping)
    || !isDeepStrictEqual(asked.discounts, discounts) || !isDeepStrictEqual(asked.customer, withoutShipping(pricing.customer))) {
    throw mismatch("The stated calculation was made for other lines, shipping, discounts, basis, currency, customer or tax id handling.");
  }
  if (stored.record.base.minor !== amount.minor) throw mismatch("amount is not the stated calculation's base.");
  /*
   * Under `final` a reverse-charged line costs its gross less its tax share (design/TAXES.md section 20, decision 12):
   * the discount states exactly what the calculation took off -- the lines, shipping and other discounts less the
   * base -- and only where the calculation reverse-charged under `final`. Without it the base is the lines' sum.
   */
  if (reverseCharge) {
    const gross = pricing.lineItems.reduce((sum, line) => sum + BigInt(line.quantity) * BigInt(line.unitMinor), BigInt(pricing.shipping?.minor ?? "0"))
      - discounts.reduce((sum, discount) => sum + BigInt(discount.minor), BigInt(0));
    if (pricing.basis !== "final" || (stored.record.flags & PhisTaxCalculationFlag.ReverseCharge) === 0 || reverseCharge.minor === "0"
      || (gross - BigInt(stored.record.base.minor)).toString() !== reverseCharge.minor) {
      throw mismatch("The reverse-charge discount is not what the stated calculation reverse-charged.");
    }
  }
  return stored.record;
}

/** The tax a payment under `stated` charges, as Core handed it to the Provider with `create` or `charge`; `null` under every other handling. */
export function phisPaymentStatedTaxesOf(operations: readonly PhisStoredPaymentOperation[]): PhisPaymentAddition[] | null {
  const origin = operations.find(operation => operation.command.action === "create" || operation.command.action === "charge");
  if (!origin || (origin.command.action !== "create" && origin.command.action !== "charge")) return null;
  return origin.command.statedTaxes ? structuredClone([...origin.command.statedTaxes]) : null;
}

/**
 * `refund`'s `tax` under `stated` (PAYMENTS.md section 12): absent or `null` -- in proportion to the money over
 * the lines; a list -- what each line gives back, tax included, each line (or `shipping`) once, adding up to
 * `minor`; `all` -- everything still captured, which the caller checks under the payment's lock.
 */
export function validatePhisPaymentRefundTax(value: unknown, pricing: PhisStatedPricing, minor: string): PhisPaymentRefundTax {
  if (value === undefined || value === null) return null;
  if (value === "all") return "all";
  const invalid = (message: string) => new PhisPaymentError("invalid_input", message);
  if (!Array.isArray(value) || value.length === 0 || value.length > pricing.lineItems.length + 1) throw invalid("tax is all, or what each line gives back.");
  const references = new Set([...pricing.lineItems.map(line => line.reference), ...(pricing.shipping ? ["shipping"] : [])]);
  const seen = new Set<string>();
  let sum = BigInt(0);
  const lines = value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(key => key !== "reference" && key !== "minor")) throw invalid("A tax line is { reference, minor }.");
    const { reference, minor: given } = entry as { reference: unknown; minor: unknown };
    requirePhisPaymentReference(reference);
    requirePhisPaymentMinor(given, true);
    if (!references.has(reference) || seen.has(reference)) throw invalid("A tax line names a line of the payment, or its shipping, each once.");
    seen.add(reference);
    sum += BigInt(given);
    return { reference, minor: given };
  });
  if (sum.toString() !== minor) throw invalid("The tax lines add up to the refund's minor.");
  return lines;
}

/** The payment learns its recorded sale, under its row lock, beside whoever holds its lease; once. */
async function linkPaymentTax(db: PoolClient, siteId: number, paymentId: string, transaction: PhisTaxTransaction) {
  const payment = await readPhisPayment(db, siteId, paymentId, null, true);
  if (!payment || payment.record.taxTransactionId === transaction.id) return;
  if (payment.record.taxTransactionId !== null) throw new PhisTaxError("invalid_state", "The payment names another tax transaction.");
  payment.record.taxTransactionId = transaction.id; payment.record.version += 1;
  await writePhisPayment(db, payment, { operationId: null, refundId: null }, { keepLease: true });
}

/** The refund learns its reversal and carries its tax as its additions; the payment's version moves with it. */
async function linkRefundTax(db: PoolClient, siteId: number, paymentId: string, refundId: string, transaction: Pick<PhisTaxTransaction, "id" | "additions">) {
  const payment = await readPhisPayment(db, siteId, paymentId, null, true);
  const refund = payment ? (await listPhisPaymentRefunds(db, paymentId)).find(entry => entry.record.id === refundId) : undefined;
  if (!payment || !refund || refund.record.taxTransactionId === transaction.id) return;
  if (refund.record.taxTransactionId !== null) throw new PhisTaxError("invalid_state", "The refund names another tax transaction.");
  refund.record.taxTransactionId = transaction.id;
  refund.record.additions = structuredClone([...transaction.additions]);
  await writePhisPaymentRefund(db, refund);
  payment.record.version += 1;
  await writePhisPayment(db, payment, { operationId: null, refundId }, { keepLease: true });
}

/**
 * The worker of `tax` tasks (`payments.records.collect`): the sale of a captured payment under `stated`,
 * posted when Core observed the capture, or the reversal of one of its refunds once the sale is recorded,
 * through the engine of `taxes:v1` under the payment's consumer. A tax service that does not answer leaves the
 * task to be asked again; a refusal gives it up at once, for staff to retry (`phis tax recordings retry`).
 */
export function phisPaymentTaxRecorder(options: {
  pool: Pool;
  resolveProvider: (profile: PhisTaxProfile, siteKey: string) => Promise<PhisTaxProviderV1>;
  providerFailed?: (failure: PhisTaxProviderFailure) => void;
}): PhisPaymentTaxRecorder {
  return async ({ task, payment, signal }) => {
    const pricing = payment.record.pricing;
    if (pricing.tax !== "stated" || pricing.taxes.calculationId === null) throw new PhisPaymentTaxRefusal("invalid_state", "The payment states no tax.");
    const engine = new PhisTaxEngine({ pool: options.pool, scope: { siteId: payment.siteId, siteKey: task.siteKey, consumerAddonId: payment.consumerAddonId }, signal,
      resolveProvider: profile => options.resolveProvider(profile, task.siteKey), merchantAuthorized: async () => false, providerFailed: options.providerFailed });
    const link = { paymentId: payment.record.id, mode: payment.record.mode, instrumentCountry: payment.record.totals?.instrumentCountry ?? null };
    try {
      if (task.refundId === null) {
        if (payment.record.status !== "captured") throw new PhisPaymentTaxRefusal("invalid_state", "The payment is not captured.");
        await engine.recordPayment({ calculationId: pricing.taxes.calculationId, payment: { ...link, refundId: null }, postedAt: task.factAt,
          linked: (db, transaction) => linkPaymentTax(db, payment.siteId, payment.record.id, transaction) });
        return "done";
      }
      // A refund's reversal waits for the sale it reverses.
      if (payment.record.taxTransactionId === null) return "wait";
      const refund = (await listPhisPaymentRefunds(options.pool, payment.record.id)).find(entry => entry.record.id === task.refundId);
      if (!refund || refund.record.status !== "succeeded") throw new PhisPaymentTaxRefusal("invalid_state", "The refund did not succeed.");
      // A recorded refund (`recordRefund`) is reversed as any other: by its status, `replacesId` and operation.
      // A refund that makes a failed one good records no second reversal: it carries the first one's. That one may
      // have made another good itself and failed before it carried anything, so the chain is followed down.
      const all = refund.record.replacesId === null ? [] : await listPhisPaymentRefunds(options.pool, payment.record.id);
      let stating = refund;
      while (stating.record.replacesId !== null) {
        const replaced = all.find(entry => entry.record.id === stating.record.replacesId);
        if (!replaced) break;
        if (replaced.record.taxTransactionId) {
          // Where a refund that makes the same one good has a reversal of its own (settled by hand), the replaced
          // one's is the surplus: each of the others records its own, so exactly that one is corrected by hand.
          if (all.some(entry => entry.record.replacesId === replaced.record.id && entry.record.taxTransactionId !== null
            && entry.record.taxTransactionId !== replaced.record.taxTransactionId)) break;
          const reversal = { id: replaced.record.taxTransactionId, additions: replaced.record.additions ?? [] };
          await withPoolTransaction(options.pool, db => linkRefundTax(db, payment.siteId, payment.record.id, refund.record.id, reversal));
          return "done";
        }
        // Where its reversal is still being worked on, its task says first what becomes of it.
        if (await readPhisPaymentRecordTaskState(options.pool, payment.record.id, replaced.record.id, "tax") === "pending") return "wait";
        stating = replaced;
      }
      // Replaced refunds that were never reversed leave the first one's stated lines to this one.
      const operation = stating.operationId ? (await listPhisPaymentOperations(options.pool, payment.record.id)).find(entry => entry.record.id === stating.operationId) : undefined;
      // A refund made outside Core names no lines: its money is reversed in proportion, as an absent `tax` is.
      // Lines stated for another amount (settled by hand) say nothing about this one.
      const lines = stating.record.amount.minor === refund.record.amount.minor
        ? (operation?.request as { tax?: PhisPaymentRefundTax } | undefined)?.tax ?? null : null;
      await engine.reversePayment({ saleId: payment.record.taxTransactionId, payment: { ...link, refundId: refund.record.id }, refundMinor: refund.record.amount.minor,
        lines: lines === null ? null : lines === "all" ? "all" : [...lines], linked: (db, transaction) => linkRefundTax(db, payment.siteId, payment.record.id, refund.record.id, transaction) });
      return "done";
    } catch (error) {
      if (!(error instanceof PhisTaxError)) throw error;
      // The tax service did not answer, or another run holds the same work: asked again.
      if (error.code === "provider_unavailable") throw new Error(error.message);
      throw new PhisPaymentTaxRefusal(error.code, error.message);
    }
  };
}

/** The calculation was asked for the main address; a differing shipping address is not part of it. */
export function withoutShipping(customer: PhisPaymentCustomerDetails): PhisPaymentCustomerDetails {
  const { shipping: _shipping, ...main } = customer;
  return main;
}
