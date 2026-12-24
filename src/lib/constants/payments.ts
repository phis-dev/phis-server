import type { PhisPaymentErrorCode, PhisPaymentTaxCategory } from "@phis/contracts/payments";

export const PHIS_PAYMENT_ERROR_CODES: readonly PhisPaymentErrorCode[] = [
  "invalid_input", "not_found", "forbidden", "profile_unavailable", "method_unavailable", "unsupported_operation",
  "invalid_state", "active_attempt_exists", "idempotency_conflict", "payment_declined", "provider_rejected", "provider_unavailable", "reconciliation_required",
  "customer_action_required", "stored_method_unavailable", "rate_limited", "quote_outdated", "tax_calculation_mismatch", "tax_calculation_expired", "tax_unavailable",
];

export const PHIS_PAYMENT_LEASE_SECONDS = 60;
/** How often a reconciliation repeats its observation because a notification arrived while it held the payment. */
export const PHIS_PAYMENT_KNOCK_REPEATS = 3;
export const PHIS_PAYMENT_CALL_TIMEOUT_MS = 15_000;
export const PHIS_PAYMENT_RECOVERY_LIMIT = 100;
export const PHIS_PAYMENT_MAX_REFUNDS = 500;
/** The longest note of a recorded refund (`recordRefund`); `phis.payment_refunds.recorded_note` holds as much. */
export const PHIS_PAYMENT_REFUND_NOTE_LENGTH = 500;
export const PHIS_PAYMENT_INSTANCE_STALE_SECONDS = 90;
/** How long after Core last asked the Provider about a profile a consumer may ask it again. */
export const PHIS_PAYMENT_REACH_REFRESH_SECONDS = 60;
/** The most currencies one refresh of a profile's reach asks about: one Provider probe each. */
export const PHIS_PAYMENT_REACH_MAX_CURRENCIES = 16;

export const PHIS_PAYMENT_TAX_CATEGORIES: readonly PhisPaymentTaxCategory[] = [
  "general", "reduced-goods", "digital-goods", "digital-service", "service", "shipping", "exempt",
];
export const PHIS_PAYMENT_MAX_LINE_ITEMS = 200;
export const PHIS_PAYMENT_MAX_LINE_QUANTITY = 1_000_000;
export const PHIS_PAYMENT_MAX_DISCOUNTS = 20;
export const PHIS_PAYMENT_MAX_TAX_IDS = 8;
export const PHIS_PAYMENT_MAX_PROVIDER_TAX_CODES = 8;
export const PHIS_PAYMENT_MAX_ADDITIONS = 64;
/** The latest end a method may declare for its checkout (`checkoutExpiry.maxSeconds`): 31 days. */
export const PHIS_PAYMENT_MAX_CHECKOUT_EXPIRY_SECONDS = 31 * 86_400;
export const PHIS_PAYMENT_TEXT_LENGTH = 200;
/**
 * The reserved stated discount by which a reverse charge under `stated` with the basis `final` reduces a
 * payment to its calculation's base (`PhisPaymentDiscount`, design/TAXES.md section 20 decision 12): stated by
 * the consumer and checked by Core, or stated by Core for what it calculates itself. Refused anywhere else.
 */
export const PHIS_PAYMENT_REVERSE_CHARGE_DISCOUNT = "reverse-charge";
export const PHIS_PAYMENT_REVERSE_CHARGE_LABEL = "Reverse charge";
