import "server-only";

import { PhisBillingDocumentFlag, type PhisBillingDocument } from "@phis/contracts/billing";
import type { PhisPaymentSubscriptionPeriod } from "@phis/contracts/payments";

import { readPhisPaymentSubscription } from "@/db/payment-subscriptions.mts";
import { ensureEntitlementSubject } from "@/db/entitlements.mts";
import { listEntitlementListenersOf } from "@/lib/addons/commerce-listeners";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { getPool } from "@/lib/db";
import { PhisPaymentEngine } from "@/lib/payments/engine";
import { PhisPaymentError } from "@/lib/payments/validation";
import { PhisTaxError } from "@/lib/taxes/validation";

import { listPhisBillingListeners } from "./capability.ts";
import {
  phisBillingStaffDocument, recordPhisBillingSettlement, writeOffPhisBillingDocument, type PhisBillingActor, type PhisBillingDocumentLocator,
} from "./documents.ts";
import { reversePhisBillingReminderTax } from "./dunning-tax.ts";
import { phisBillingWithRecorderNames } from "./routes.ts";
import {
  PHIS_BILLING_SETTLEMENT_METHODS, PhisBillingError, readPhisBillingDayOrInstant, readPhisBillingMoney, readPhisBillingText,
} from "./validation.ts";

/**
 * Accounting's own writes to a merchant document, for Admin and Accountant (the route's guard,
 * `requireSiteBillingApiContext`): a receipt of money recorded by hand -- a bank transfer, a QR payment, cash
 * -- and a write-off. They are `billing:v1` `recordSettlement` and `writeOff` as the issuer would make them,
 * with the acting person as `recordedBy`, and owe `billing-document.changed` to the issuer and the seller.
 *
 * A settlement that pays a subscription period's invoice (collection mode `invoice`) settles the period in
 * the same request, through `payments:v1` `settlePeriodByDocument` under the subscription's consumer and its
 * grant (`subscription-cancel`), so staff need no second step.
 */

type Staff = { siteId: number; siteKey: string; timeZone: string; actorUserId: number };

function actorOf(staff: Staff): PhisBillingActor {
  return { siteId: staff.siteId, addonId: null, actorUserId: staff.actorUserId, billingStaff: async () => true, listeners: listPhisBillingListeners };
}

/** The acting person's subject, made where they never needed one: what `recordedBy` names. */
async function actingSubject(staff: Staff) {
  return ensureEntitlementSubject(getPool(), staff.siteId, staff.actorUserId);
}

function body(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PhisBillingError("invalid_input", "The body is a JSON object.");
  return value as Record<string, unknown>;
}

/** What settling the period answered: the period, or why it was not settled (the settlement stands either way). */
export type PhisBillingPeriodSettlement = { period: PhisPaymentSubscriptionPeriod | null; periodRefusal: { code: string; error: string } | null };

/**
 * The subscription period a paid invoice asks for, settled by it: only an `available` merchant invoice naming
 * a period of a subscription under `invoice`, once `paid`. Repeating it answers the period as it is (the key is
 * the invoice's). Nothing for any other document.
 */
export async function settlePhisBillingPeriodOf(staff: Staff, document: PhisBillingDocument): Promise<PhisBillingPeriodSettlement> {
  const link = document.subscription;
  if (document.kind !== "invoice" || document.source.kind !== "addon" || document.status !== "available" || !link || link.periodIndex === null
    || document.paymentState?.state !== "paid") return { period: null, periodRefusal: null };
  const subscription = await readPhisPaymentSubscription(getPool(), staff.siteId, link.subscriptionId, document.consumerAddonId);
  if (!subscription || subscription.record.collection.mode !== "invoice") return { period: null, periodRefusal: null };
  const engine = new PhisPaymentEngine({
    pool: getPool(), scope: { siteId: staff.siteId, siteKey: staff.siteKey, consumerAddonId: document.consumerAddonId },
    signal: AbortSignal.timeout(15_000),
    publicBaseUrl: async () => { throw new PhisPaymentError("unsupported_operation"); },
    // Settling by a document reaches no Provider and authorizes no merchant action.
    resolveProvider: async () => { throw new PhisPaymentError("unsupported_operation"); },
    merchantAuthorized: async () => false,
    entitlementListeners: () => listEntitlementListenersOf(getPhisAddonInstalledManifest()),
  });
  try {
    const period = await engine.settlePeriodByDocument({ subscriptionId: link.subscriptionId, periodIndex: link.periodIndex, documentId: document.id,
      at: document.paymentState.at, idempotencyKey: `billing-document-${document.id}` });
    return { period, periodRefusal: null };
  } catch (error) {
    if (error instanceof PhisPaymentError) return { period: null, periodRefusal: { code: error.code, error: error.message || error.code } };
    throw error;
  }
}

/** An optional text of a staff request: absent, `null` and `""` (a Form field that was cleared) are `null`, as on the tax routes. */
function optionalText(value: unknown): unknown {
  return value === undefined || value === "" ? null : value;
}

/**
 * `POST .../billing-documents/:id/settlements`: `{ at, amount: { currency, minor }, method, reference?,
 * idempotencyKey }`, `at` a day in the Site's time zone or an instant, `amount` what the `money` Form field
 * holds and in the document's currency (another is refused); `payment` is refused here -- a settlement by
 * payment comes with its payment. `reference` `""` is none.
 */
export async function recordPhisBillingSettlementByStaff(staff: Staff, documentId: string, input: unknown) {
  const given = body(input);
  if (given.method === "payment" || !PHIS_BILLING_SETTLEMENT_METHODS.includes(given.method as never)) {
    throw new PhisBillingError("invalid_input", "method is transfer, cash, offset or other; a settlement by payment comes with its payment.");
  }
  const at = readPhisBillingDayOrInstant(given.at, "at", staff.timeZone);
  const amount = readPhisBillingMoney(given.amount, "amount");
  // The document's currency is known once it is read, under its lock.
  const inCurrency: PhisBillingDocumentLocator = async (db, actor, id) => {
    const document = await phisBillingStaffDocument(db, actor, id);
    const currency = document.record.total.currency;
    if (amount.currency !== currency) throw new PhisBillingError("invalid_input", `amount is in ${currency}, the document's currency.`);
    return document;
  };
  const document = await recordPhisBillingSettlement(actorOf(staff), {
    documentId,
    idempotencyKey: readPhisBillingText(given.idempotencyKey, "idempotencyKey", 255),
    settlement: { at, minor: amount.minor, method: given.method as "transfer", paymentId: null,
      reference: optionalText(given.reference) as string | null, recordedBy: await actingSubject(staff) },
  }, inCurrency);
  const settled = await settlePhisBillingPeriodOf(staff, document);
  schedulePhisAddonEventDelivery(staff.siteId);
  const [named] = await phisBillingWithRecorderNames(staff.siteId, [document]);
  return { document: named!, ...settled };
}

/**
 * `POST .../billing-documents/:id/write-off`: `{ reason, idempotencyKey }`, now, by the acting person; the
 * answer's document carries the recorders' names (`phisBillingWithRecorderNames`). Core
 * reverses no tax: the issuer, told by `billing-document.changed`, reverses it where its settings reduce the
 * tax for a bad debt (`taxes.reverse`).
 */
export async function writeOffPhisBillingDocumentByStaff(staff: Staff, documentId: string, input: unknown) {
  const given = body(input);
  const document = await writeOffPhisBillingDocument(actorOf(staff), {
    documentId, reason: given.reason as string, at: new Date().toISOString(), recordedBy: await actingSubject(staff),
  }, { locate: phisBillingStaffDocument, idempotencyKey: given.idempotencyKey as string });
  schedulePhisAddonEventDelivery(staff.siteId);
  const taxReversal = await reverseCoreReminderTax(staff, document);
  const [named] = await phisBillingWithRecorderNames(staff.siteId, [document]);
  return { document: named!, taxReversal };
}

/**
 * The tax of a written-off reminder Core issued, reversed by Core for the unpaid part of its fee
 * (`reversePhisBillingReminderTax`): no issuer reverses what Core recorded. Idempotent per reminder, so the
 * same write-off asked again retries a reversal that failed. `null` where it went through or there was none;
 * the refusal otherwise (the write-off stands).
 */
async function reverseCoreReminderTax(staff: Staff, document: PhisBillingDocument): Promise<{ code: string; error: string } | null> {
  if ((document.flags & PhisBillingDocumentFlag.IssuedByCore) === 0 || !document.taxTransactionId || !document.writtenOff) return null;
  try {
    await reversePhisBillingReminderTax({ siteId: staff.siteId, siteKey: staff.siteKey, reminder: document, signal: AbortSignal.timeout(60_000) });
    return null;
  } catch (error) {
    if (error instanceof PhisTaxError) return { code: error.code, error: error.message || error.code };
    throw error;
  }
}
