import type {
  PhisBillingDocumentContent, PhisBillingDocumentIssuer, PhisBillingDocumentKind, PhisBillingDocumentLine, PhisBillingDocumentLineKind, PhisBillingParty,
  PhisBillingPaymentCode, PhisBillingPaymentInstructions, PhisBillingPaymentState, PhisBillingReferenceType, PhisBillingSettlementMethod,
} from "@phis/contracts/billing";
import type { PhisPaymentMoney } from "@phis/contracts/payments";
import { PHIS_PAYMENT_CURRENCY_EXPONENTS } from "@phis/contracts/payments";
import type { PhisTaxability } from "@phis/contracts/taxes";
import { PHIS_PAYMENT_TAX_CATEGORIES } from "../constants/payments.ts";
import { phisBillingCalendarOf } from "./number-template.ts";
import {
  PHIS_BILLING_REFERENCE_TYPES, isPhisBillingIban, isPhisBillingIso11649, isPhisBillingQrIban, isPhisBillingQrReference, phisBillingCompactReference,
  phisBillingPaymentCodeIssue,
} from "./payment-code.ts";

/** What `billing:v1` refuses, with the code a route answers by (`PhisBillingError.status`). */
export type PhisBillingErrorCode = "invalid_input" | "forbidden" | "not_found" | "invalid_state" | "idempotency_conflict" | "unavailable";

export class PhisBillingError extends Error {
  readonly code: PhisBillingErrorCode;
  constructor(code: PhisBillingErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "PhisBillingError";
  }
  get status() {
    return { invalid_input: 400, forbidden: 403, not_found: 404, invalid_state: 409, idempotency_conflict: 409, unavailable: 503 }[this.code];
  }
}

export const PHIS_BILLING_KINDS: readonly PhisBillingDocumentKind[] = ["invoice", "credit-note", "reminder", "receipt", "confirmation"];
export const PHIS_BILLING_NUMBERED_KINDS: readonly PhisBillingDocumentKind[] = ["invoice", "credit-note", "reminder"];
export const PHIS_BILLING_PAYMENT_STATES: readonly PhisBillingPaymentState[] = ["open", "partially-paid", "paid", "written-off"];
export const PHIS_BILLING_LINE_KINDS: readonly PhisBillingDocumentLineKind[] = ["item", "shipping", "discount", "fee", "interest"];
export const PHIS_BILLING_SETTLEMENT_METHODS: readonly PhisBillingSettlementMethod[] = ["payment", "transfer", "cash", "offset", "other"];
export const PHIS_BILLING_TAXABILITIES: readonly PhisTaxability[] = ["taxable", "zero-rated", "exempt", "outside-scope", "reverse-charge", "not-registered"];
/** The kinds that are addressed to a buyer by name and address: every sale is documented by a full invoice. */
export const PHIS_BILLING_ADDRESSED_KINDS: readonly PhisBillingDocumentKind[] = ["invoice", "credit-note", "reminder"];
/** The highest reminder level Core keeps. */
export const PHIS_BILLING_REMINDER_LEVEL_MAX = 9;
/** The Site's retention period of billing documents, in years: the default and the bounds an operator sets it within. */
export const PHIS_BILLING_RETENTION_YEARS_DEFAULT = 10;
export const PHIS_BILLING_RETENTION_YEARS_MIN = 1;
export const PHIS_BILLING_RETENTION_YEARS_MAX = 30;

const invalid = (message: string): never => { throw new PhisBillingError("invalid_input", message); };
const ISO_INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$/;
const MINOR = /^(0|[1-9][0-9]{0,15})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function readPhisBillingText(value: unknown, field: string, max = 200): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max || /[\x00-\x08\x0b-\x1f\x7f]/.test(value)) invalid(`${field} is 1 to ${max} characters of text.`);
  return value as string;
}

function readOptionalText(value: unknown, field: string, max = 200): string | null {
  return value === null ? null : readPhisBillingText(value, field, max);
}

export function readPhisBillingInstant(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_INSTANT.test(value) || !Number.isFinite(Date.parse(value))) invalid(`${field} is an ISO instant with a zone.`);
  return new Date(value as string).toISOString();
}

export function readPhisBillingMinor(value: unknown, field: string): string {
  if (typeof value !== "string" || !MINOR.test(value)) invalid(`${field} is a whole number of minor units.`);
  return value as string;
}

function readCurrency(value: unknown, field: string): string {
  if (typeof value !== "string" || !Object.hasOwn(PHIS_PAYMENT_CURRENCY_EXPONENTS, value)) invalid(`${field} is a currency a payment accepts.`);
  return value as string;
}

export function readPhisBillingMoney(value: unknown, field: string, currency?: string): PhisPaymentMoney {
  if (!isRecord(value)) return invalid(`${field} is { currency, minor }.`);
  const money = { currency: readCurrency(value.currency, `${field}.currency`), minor: readPhisBillingMinor(value.minor, `${field}.minor`) };
  if (currency && money.currency !== currency) invalid(`${field} is in ${currency}, the document's currency.`);
  return money;
}

function readParty(value: unknown, field: string): PhisBillingParty {
  if (!isRecord(value)) return invalid(`${field} is a party.`);
  if (!Array.isArray(value.addressLines) || value.addressLines.length > 6) invalid(`${field}.addressLines is a list of at most 6 lines.`);
  if (typeof value.country !== "string" || !/^[A-Z]{2}$/.test(value.country)) invalid(`${field}.country is an ISO 3166-1 alpha-2 code.`);
  return {
    name: readPhisBillingText(value.name, `${field}.name`),
    addressLines: (value.addressLines as unknown[]).map((line, index) => readPhisBillingText(line, `${field}.addressLines[${index}]`)),
    postalCode: readOptionalText(value.postalCode, `${field}.postalCode`, 32),
    city: readOptionalText(value.city, `${field}.city`, 100),
    country: value.country as string,
    taxId: readOptionalText(value.taxId, `${field}.taxId`, 64),
  };
}

function readPeriod(value: unknown, field: string): { from: string; to: string } | null {
  if (value === null) return null;
  if (!isRecord(value)) return invalid(`${field} is { from, to } or null.`);
  const period = { from: readPhisBillingInstant(value.from, `${field}.from`), to: readPhisBillingInstant(value.to, `${field}.to`) };
  if (Date.parse(period.to) < Date.parse(period.from)) invalid(`${field} ends before it starts.`);
  return period;
}

const DECIMAL = /^[0-9]{1,12}(\.[0-9]{1,6})?$/;

function readTaxability(value: unknown, field: string): PhisTaxability {
  if (typeof value !== "string" || !(PHIS_BILLING_TAXABILITIES as readonly string[]).includes(value)) invalid(`${field} is one of ${PHIS_BILLING_TAXABILITIES.join(", ")}.`);
  return value as PhisTaxability;
}

function readLine(value: unknown, field: string): PhisBillingDocumentLine {
  if (!isRecord(value)) return invalid(`${field} is a line.`);
  if (typeof value.kind !== "string" || !(PHIS_BILLING_LINE_KINDS as readonly string[]).includes(value.kind)) invalid(`${field}.kind is one of ${PHIS_BILLING_LINE_KINDS.join(", ")}.`);
  if (typeof value.quantity !== "string" || !DECIMAL.test(value.quantity)) invalid(`${field}.quantity is a decimal string.`);
  if (value.taxRate !== null && (typeof value.taxRate !== "string" || !/^[0-9]{1,3}(\.[0-9]{1,4})?$/.test(value.taxRate))) invalid(`${field}.taxRate is a decimal string or null.`);
  if (typeof value.taxCategory !== "string" || !(PHIS_PAYMENT_TAX_CATEGORIES as readonly string[]).includes(value.taxCategory)) invalid(`${field}.taxCategory is one of ${PHIS_PAYMENT_TAX_CATEGORIES.join(", ")}.`);
  const taxability = readTaxability(value.taxability, `${field}.taxability`);
  // Interest for late payment is damages, never a supply: no tax anywhere (D9).
  if (value.kind === "interest" && taxability !== "outside-scope") invalid(`${field} is interest, which is outside-scope.`);
  return {
    reference: readPhisBillingText(value.reference, `${field}.reference`, 96),
    kind: value.kind as PhisBillingDocumentLineKind,
    description: readPhisBillingText(value.description, `${field}.description`, 500),
    quantity: value.quantity as string,
    unit: readOptionalText(value.unit, `${field}.unit`, 16),
    unitMinor: readPhisBillingMinor(value.unitMinor, `${field}.unitMinor`),
    lineMinor: readPhisBillingMinor(value.lineMinor, `${field}.lineMinor`),
    taxRate: value.taxRate as string | null,
    taxCategory: value.taxCategory as PhisBillingDocumentLine["taxCategory"],
    taxability,
    servicePeriod: readPeriod(value.servicePeriod, `${field}.servicePeriod`),
  };
}

/** A route id of the issuing Add-on, as its manifest names it. */
const ROUTE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/u;

function readPaymentCode(value: unknown): PhisBillingPaymentCode | null {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.scheme !== "string" || typeof value.payload !== "string") return invalid("content.payment.paymentCode is { scheme, payload } or null.");
  return { scheme: value.scheme as PhisBillingPaymentCode["scheme"], payload: value.payload };
}

/**
 * A merchant's payment instructions: the due date, the creditor reference by its type and check digits, the
 * IBAN by its own, a QR reference only with a QR-IBAN, and a payment code that encodes what is printed.
 */
function readPaymentInstructions(value: unknown, currency: string): PhisBillingPaymentInstructions {
  if (!isRecord(value)) return invalid("content.payment is { dueAt, reference, referenceType, iban, bic, paymentCode, payRoute } or null.");
  const iban = value.iban;
  if (iban !== null && (typeof iban !== "string" || !isPhisBillingIban(iban))) invalid("content.payment.iban is an IBAN without spaces whose check digits hold, or null.");
  const bic = value.bic;
  if (bic !== null && (typeof bic !== "string" || !/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/u.test(bic))) invalid("content.payment.bic is a BIC of 8 or 11 characters, or null.");
  const referenceType = value.referenceType as PhisBillingReferenceType;
  if (!PHIS_BILLING_REFERENCE_TYPES.includes(referenceType)) invalid(`content.payment.referenceType is one of ${PHIS_BILLING_REFERENCE_TYPES.join(", ")}.`);
  const reference = readOptionalText(value.reference, "content.payment.reference", 40);
  if ((reference === null) !== (referenceType === "none")) invalid("content.payment.reference is null exactly where referenceType is none.");
  if (referenceType === "qr-reference" && !isPhisBillingQrReference(phisBillingCompactReference(reference!))) invalid("content.payment.reference is a QR reference of 27 digits whose check digit holds.");
  if (referenceType === "iso11649" && !isPhisBillingIso11649(phisBillingCompactReference(reference!))) invalid("content.payment.reference is an ISO 11649 reference (RF...) whose check digits hold.");
  // The Swiss rule both ways: a QR reference is paid to a QR-IBAN, and a QR-IBAN is paid with one.
  if ((referenceType === "qr-reference") !== (iban !== null && isPhisBillingQrIban(iban as string))) invalid("A QR reference is paid to a QR-IBAN, and a QR-IBAN with a QR reference.");
  const paymentCode = readPaymentCode(value.paymentCode);
  if (paymentCode) {
    const issue = phisBillingPaymentCodeIssue(paymentCode, { currency, iban: iban as string | null, reference, referenceType });
    if (issue) invalid(`content.payment.paymentCode: ${issue}`);
  }
  const payRoute = value.payRoute;
  if (payRoute !== null && (typeof payRoute !== "string" || !ROUTE_ID.test(payRoute))) invalid("content.payment.payRoute is the id of a route of the issuing Add-on, or null.");
  return {
    dueAt: readPhisBillingInstant(value.dueAt, "content.payment.dueAt"), reference, referenceType, iban: iban as string | null, bic: bic as string | null,
    paymentCode, payRoute: payRoute as string | null,
  };
}

/**
 * What an issued document says, normalized: every part in its place and in the document's currency, the
 * total the sum of the net and the taxes. Core does not recompute a line; what is printed is the issuer's.
 */
export function readPhisBillingContent(value: unknown, kind: PhisBillingDocumentKind): PhisBillingDocumentContent {
  if (!isRecord(value)) return invalid("content is the document's structured content.");
  if (typeof value.locale !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value.locale)) invalid("content.locale is a locale such as de-CH.");
  const currency = readCurrency(value.currency, "content.currency");
  if (value.basis !== "final" && value.basis !== "net") invalid("content.basis is final or net.");
  // A reminder's own lines are only what it charges itself; one that charges nothing has none.
  const fewest = kind === "reminder" ? 0 : 1;
  if (!Array.isArray(value.lines) || value.lines.length < fewest || value.lines.length > 500) invalid(`content.lines is a list of ${fewest} to 500 lines.`);
  const lines = (value.lines as unknown[]).map((line, index) => readLine(line, `content.lines[${index}]`));
  if (new Set(lines.map(line => line.reference)).size !== lines.length) invalid("content.lines name each reference once.");
  if (kind === "reminder" && lines.some(line => line.kind !== "fee" && line.kind !== "interest")) invalid("A reminder's own lines are a fee or interest.");
  if (!isRecord(value.totals) || !Array.isArray(value.totals.taxes) || value.totals.taxes.length > 20) invalid("content.totals is { net, taxes, total }.");
  const totals = value.totals as Record<string, unknown>;
  const taxes = (totals.taxes as unknown[]).map((entry, index) => {
    // A tax service may state no rate (`null`); a rate stated is a percentage ("8.1").
    if (!isRecord(entry) || (entry.rate !== null && (typeof entry.rate !== "string" || !/^[0-9]{1,3}(\.[0-9]{1,4})?$/.test(entry.rate)))) {
      return invalid(`content.totals.taxes[${index}] is { rate, jurisdiction, taxability, base, tax }, rate a percentage or null.`);
    }
    // Spelled as a payment addition's jurisdiction ("DE", "US-CA"); null where the document states none.
    if (entry.jurisdiction !== null && (typeof entry.jurisdiction !== "string" || !/^[A-Z]{2}(-[A-Z0-9]{1,8})?$/.test(entry.jurisdiction))) {
      return invalid(`content.totals.taxes[${index}].jurisdiction is an ISO country code, optionally with a region ("DE", "US-CA"), or null.`);
    }
    const taxability = readTaxability(entry.taxability, `content.totals.taxes[${index}].taxability`);
    const tax = readPhisBillingMoney(entry.tax, `content.totals.taxes[${index}].tax`, currency);
    // Only a taxable base carries tax; a reverse-charged, exempt or zero-rated one is printed with zero beside it.
    if (taxability !== "taxable" && tax.minor !== "0") invalid(`content.totals.taxes[${index}] is ${taxability}, which carries no tax.`);
    return { rate: entry.rate as string | null, jurisdiction: entry.jurisdiction as string | null, taxability, base: readPhisBillingMoney(entry.base, `content.totals.taxes[${index}].base`, currency), tax };
  });
  const keys = taxes.map(entry => `${entry.jurisdiction ?? ""}|${entry.rate === null ? "-" : entry.rate.includes(".") ? entry.rate.replace(/0+$/u, "").replace(/\.$/u, "") : entry.rate}|${entry.taxability}`);
  if (new Set(keys).size !== keys.length) invalid("content.totals.taxes hold one entry per jurisdiction, rate and taxability.");
  const net = readPhisBillingMoney(totals.net, "content.totals.net", currency);
  const total = readPhisBillingMoney(totals.total, "content.totals.total", currency);
  if (BigInt(net.minor) + taxes.reduce((sum, entry) => sum + BigInt(entry.tax.minor), BigInt(0)) !== BigInt(total.minor)) {
    invalid("content.totals.total is the net plus the taxes.");
  }
  if (value.payment !== null && kind !== "invoice" && kind !== "reminder") invalid("content.payment is only for an invoice or a reminder.");
  if (value.payment === null && kind === "reminder") invalid("A reminder states its new due date (content.payment).");
  const payment = value.payment === null ? null : readPaymentInstructions(value.payment, currency);
  let reminder: PhisBillingDocumentContent["reminder"] = null;
  if (kind === "reminder") {
    const entry = value.reminder;
    if (!isRecord(entry) || !Number.isInteger(entry.level) || (entry.level as number) < 1 || (entry.level as number) > PHIS_BILLING_REMINDER_LEVEL_MAX) {
      return invalid(`content.reminder is { level, openMinor }, the level 1 to ${PHIS_BILLING_REMINDER_LEVEL_MAX}.`);
    }
    reminder = { level: entry.level as number, openMinor: readPhisBillingMinor(entry.openMinor, "content.reminder.openMinor") };
    if (reminder.openMinor === "0") invalid("content.reminder.openMinor is what is still open of the invoice, more than nothing.");
  } else if (value.reminder !== null) invalid("content.reminder is only for a reminder; null for every other document.");
  const buyer = value.buyer === null ? null : readParty(value.buyer, "content.buyer");
  if (PHIS_BILLING_ADDRESSED_KINDS.includes(kind) && (buyer === null || buyer.addressLines.length === 0)) {
    invalid(`A ${kind} names its buyer with name and address (content.buyer, at least one address line).`);
  }
  return {
    locale: value.locale as string, currency, basis: value.basis as "final" | "net",
    seller: readParty(value.seller, "content.seller"),
    buyer,
    lines,
    totals: { net, taxes, total },
    servicePeriod: readPeriod(value.servicePeriod, "content.servicePeriod"),
    notes: readOptionalText(value.notes, "content.notes", 2000),
    payment,
    reminder,
  };
}

export function readPhisBillingIssuer(value: unknown, kind: "merchant" | "provider"): PhisBillingDocumentIssuer {
  if (!isRecord(value) || value.kind !== kind) return invalid(`issuer is { kind: "${kind}", name, taxId }.`);
  return { kind, name: readPhisBillingText(value.name, "issuer.name"), taxId: readOptionalText(value.taxId, "issuer.taxId", 64) };
}

/** The offset of a time zone from UTC at an instant, in milliseconds (whole seconds). */
function zoneOffsetMs(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at));
  const part = (type: string) => Number(parts.find(entry => entry.type === type)!.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second")) - Math.floor(at / 1000) * 1000;
}

/** The first moment of a day in a time zone, as an epoch instant. */
export function startOfDayIn(year: number, month: number, day: number, timeZone: string): number {
  const midnight = Date.UTC(year, month - 1, day);
  // Twice: the offset at the guess, then at the start the first answer found (a day that begins in a change).
  const first = midnight - zoneOffsetMs(midnight, timeZone);
  return midnight - zoneOffsetMs(first, timeZone);
}

/**
 * Until when a billing document is kept, the same rule for every document, whoever issued it: 1 January
 * after the calendar year of `issuedAt`, both in the Site's time zone, plus the Site's retention period in
 * years (`phis site set --billing-retention-years`; ten unless the operator set another for the Site's law --
 * OR 958f and MWSTG 70: ten; Germany: eight).
 */
export function phisBillingRetainUntil(issuedAt: string, timeZone: string, retentionYears: number): string {
  const { year } = phisBillingCalendarOf(new Date(issuedAt), timeZone);
  return new Date(startOfDayIn(year + 1 + retentionYears, 1, 1, timeZone)).toISOString();
}

/**
 * A moment as a person enters it in Accounting: a day (`YYYY-MM-DD`), meaning its start in the Site's time
 * zone, or an ISO instant with a zone. Never in the future.
 */
export function readPhisBillingDayOrInstant(value: unknown, field: string, timeZone: string, now = Date.now()): string {
  let at: string;
  if (typeof value === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(value)) {
    const [year, month, day] = value.split("-").map(Number) as [number, number, number];
    if (new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) !== value) invalid(`${field} is a day (YYYY-MM-DD) or an ISO instant with a zone.`);
    at = new Date(startOfDayIn(year, month, day, timeZone)).toISOString();
  } else {
    if (typeof value !== "string" || !ISO_INSTANT.test(value) || !Number.isFinite(Date.parse(value))) invalid(`${field} is a day (YYYY-MM-DD) or an ISO instant with a zone.`);
    at = new Date(value as string).toISOString();
  }
  if (Date.parse(at) > now) invalid(`${field} lies in the future.`);
  return at;
}
