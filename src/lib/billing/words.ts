import { PHIS_PAYMENT_CURRENCY_EXPONENTS } from "@phis/contracts/payments";

import { PHI_CANONICAL_SOURCE_LOCALE, normalizeLocale } from "@/lib/locale";
import { translateWithCache } from "@/lib/translations";

/** How Core words what it writes on and about a billing document, in the document's language. */
export function phisBillingTranslator(locale: string) {
  const target = normalizeLocale(locale);
  return (msg: string, ctx: string) => target === PHI_CANONICAL_SOURCE_LOCALE ? Promise.resolve(msg) : translateWithCache({ locale: target, msg, ctx });
}

export function phisBillingMoney(minor: string | bigint, currency: string, locale: string) {
  const exponent = PHIS_PAYMENT_CURRENCY_EXPONENTS[currency as keyof typeof PHIS_PAYMENT_CURRENCY_EXPONENTS] ?? 2;
  const value = Number(minor) / 10 ** exponent;
  try { return new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent }).format(value); }
  catch { return `${currency} ${value.toFixed(exponent)}`; }
}
