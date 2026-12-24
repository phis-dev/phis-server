import "server-only";
import { countPhisPaymentSubscriptionsUnchargeable } from "../../db/payment-subscriptions.mts";
import { logRuntimeEvent, normalizeLogThrowable } from "../log";
import { raisePhiCoreNotice, resolvePhiCoreNotice, settlePhiCoreNotice } from "../notices/raise";
import type { PhisPaymentAccountingNotice } from "./types.ts";

export const PHIS_PAYMENT_UNCHARGEABLE_NOTICE = "subscription-charges-unavailable";
export const PHIS_PAYMENT_DISPUTED_NOTICE = "payment-disputed";
export const PHIS_PAYMENT_DISPUTE_CHANGED_NOTICE = "payment-dispute-changed";
export const PHIS_PAYMENT_REFUND_UNMATCHED_NOTICE = "payment-refund-unmatched";
export const PHIS_PAYMENT_REFUND_EXCEEDS_NOTICE = "payment-refund-exceeds";

/**
 * Writes Core's notices about payments (`core-topics.ts`) after the fact they report was committed; a notice
 * that cannot be written is logged and changes nothing of the payment.
 *
 * The subscriptions Core cannot charge are counted under the sender's lock and said in one notice per Site. A
 * dispute is one notice per payment: opened while it waits, closed with how it ended; one first seen closed
 * opens and closes at once, so Accounting still hears of it. So do a closed dispute's outcome turning into the
 * other one, a refund Core could not match to a failed one, and one that brought the refunds above the captured
 * amount: nothing later would close them.
 */
export async function notifyPhisPaymentAccounting(siteId: number, notice: PhisPaymentAccountingNotice) {
  try {
    if (notice.kind === "subscription-charges") {
      await settlePhiCoreNotice({ siteId, topic: PHIS_PAYMENT_UNCHARGEABLE_NOTICE, decide: async db => {
        const waiting = await countPhisPaymentSubscriptionsUnchargeable(db, siteId);
        return waiting === 0 ? { resolve: {} } : { raise: { waiting: String(waiting) } };
      } });
      return;
    }
    const reference = notice.reference;
    if (notice.kind === "refund-unmatched") {
      const at = { siteId, topic: PHIS_PAYMENT_REFUND_UNMATCHED_NOTICE, key: notice.refund.id };
      const listed = notice.failed.slice(0, 6).map(entry => `${entry.id} (${entry.amount})`).join(", ");
      await raisePhiCoreNotice({ ...at, params: { reference, payment: notice.paymentId, refund: notice.refund.id, amount: notice.refund.amount,
        failed: notice.failed.length > 6 ? `${listed}, ...` : listed } });
      await resolvePhiCoreNotice({ ...at, params: { reference } });
      return;
    }
    if (notice.kind === "refund-exceeds") {
      const at = { siteId, topic: PHIS_PAYMENT_REFUND_EXCEEDS_NOTICE, key: notice.refund.id };
      await raisePhiCoreNotice({ ...at, params: { reference, payment: notice.paymentId, refund: notice.refund.id, amount: notice.refund.amount } });
      await resolvePhiCoreNotice({ ...at, params: { reference } });
      return;
    }
    if (notice.previous !== null && notice.previous !== "open" && notice.state !== "open") {
      const at = { siteId, topic: PHIS_PAYMENT_DISPUTE_CHANGED_NOTICE, key: notice.paymentId };
      const params = { reference, previous: notice.previous, outcome: notice.state };
      await raisePhiCoreNotice({ ...at, params });
      await resolvePhiCoreNotice({ ...at, params });
      return;
    }
    const at = { siteId, topic: PHIS_PAYMENT_DISPUTED_NOTICE, key: notice.paymentId };
    await raisePhiCoreNotice({ ...at, params: { reference } });
    if (notice.state !== "open") await resolvePhiCoreNotice({ ...at, params: { reference, outcome: notice.state } });
  } catch (error) {
    logRuntimeEvent("error", "notice.core_failed", {
      message: notice.kind === "subscription-charges" ? "The notice about a payment could not be written."
        : `The notice about payment ${notice.paymentId} could not be written; Accounting was not told. Payments with an open dispute: PAYMENTS.md section 5.`,
      error: normalizeLogThrowable(error),
      meta: { siteId, kind: notice.kind,
        ...(notice.kind === "subscription-charges" ? {} : { paymentId: notice.paymentId, reference: notice.reference }) },
    });
  }
}
