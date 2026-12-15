import { PHIS_BILLING_DUE_DAYS_MAX } from "@phis/contracts/billing";
import type { PhisBillingDeliveryChannel, PhisBillingDocumentDelivery, PhisBillingPaymentCode } from "@phis/contracts/billing";
import { PHIS_PAYMENT_CURRENCY_EXPONENTS } from "@phis/contracts/payments";

import { PHIS_BILLING_DELIVERY_CHANNELS } from "./delivery-rules.ts";
import { PhisBillingError } from "./validation.ts";

/**
 * The rules of Core's dunning (PAYMENTS.md, billing documents, dunning): the Site's settings as staff write
 * them, the step an open invoice is at, the interest a reminder charges and the payment code it carries.
 * Pure, so the job, the Accounting routes and the tests judge alike.
 *
 * Three levels: 1 the payment reminder (which the settings may switch off), 2 the first reminder, 3 the final
 * one. A level is issued once the invoice's due date, or the previous reminder's, has passed with the invoice
 * still open and the previous one gone out; the period after the last level passed, Core reminds no more and
 * marks the invoice `DunningEnded`. Every reminder of the invoice counts, whoever issued it.
 */

export const PHIS_BILLING_DUNNING_LEVELS = 3;
export const PHIS_BILLING_DUNNING_GRACE_DAYS_DEFAULT = 14;
export const PHIS_BILLING_DUNNING_GRACE_DAYS_MAX = 365;

/** Bits of a level's `flags`. */
export const PhisBillingDunningLevelFlag = {
  /** The level is skipped: only the first, the payment reminder. */
  Disabled: 1 << 0,
  /** The level's reminder charges interest on what is overdue, at the Site's rate, where one is set. */
  Interest: 1 << 1,
} as const;
const LEVEL_FLAGS = PhisBillingDunningLevelFlag.Disabled | PhisBillingDunningLevelFlag.Interest;

/** Bits of the Site's `dunning.flags`. */
export const PhisBillingDunningFlag = {
  /**
   * A reminder fee carries VAT (owner, 2026-12-07): in Switzerland and Liechtenstein it is part of the
   * consideration and taxable, in Germany and Austria it is damages and `outside-scope`. Set, Core calculates
   * and records the fee's tax itself, through the tax profile, buyer and destination of the invoice's recorded
   * tax; the calculation's answer (taxable, zero-rated, reverse charge, not registered, ...) is what is printed.
   * Unset, the fee is `outside-scope`. Interest is always `outside-scope`.
   */
  FeeTaxable: 1 << 0,
} as const;
const DUNNING_FLAGS = PhisBillingDunningFlag.FeeTaxable;

export type PhisBillingDunningLevel = {
  graceDays: number;
  fees: Record<string, string>;
  delivery: PhisBillingDeliveryChannel | null;
  flags: number;
};

export type PhisBillingSettingsValue = {
  delivery: PhisBillingDeliveryChannel;
  /** The Site's payment term for invoices in days, a whole number 0 to 90 (the range payments:v1 accepts). */
  dueDays: number;
  dunning: { series: string | null; interestRate: string | null; flags: number; levels: PhisBillingDunningLevel[] };
};

/** What holds while a Site saved nothing: e-mail, no series (no reminder yet), no interest, 14 days a level, nothing charged. */
export function phisBillingDefaultSettings(): PhisBillingSettingsValue {
  return {
    delivery: "email",
    dueDays: PHIS_BILLING_DUE_DAYS_DEFAULT,
    dunning: {
      series: null, interestRate: null, flags: 0,
      levels: Array.from({ length: PHIS_BILLING_DUNNING_LEVELS }, () => ({ graceDays: PHIS_BILLING_DUNNING_GRACE_DAYS_DEFAULT, fees: {}, delivery: null, flags: 0 })),
    },
  };
}

export const PHIS_BILLING_DUE_DAYS_DEFAULT = 30;

const invalid = (message: string): never => { throw new PhisBillingError("invalid_input", message); };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const RATE = /^(0|[1-9][0-9]{0,2})(\.[0-9]{1,4})?$/u;
const MINOR = /^(0|[1-9][0-9]{0,11})$/u;
const SERIES_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/u;

function readChannel(value: unknown, field: string, nullable: boolean): PhisBillingDeliveryChannel | null {
  if (value === null && nullable) return null;
  if (typeof value !== "string" || !(PHIS_BILLING_DELIVERY_CHANNELS as readonly string[]).includes(value)) {
    return invalid(`${field} is ${PHIS_BILLING_DELIVERY_CHANNELS.join(" or ")}${nullable ? " or null" : ""}.`);
  }
  return value as PhisBillingDeliveryChannel;
}

/** A level as staff write it; `index` 0 for the payment reminder. */
function readLevel(value: unknown, index: number): PhisBillingDunningLevel {
  const field = `dunning.levels[${index}]`;
  if (!isRecord(value)) return invalid(`${field} is { graceDays, fees, delivery, flags }.`);
  const graceDays = value.graceDays;
  if (!Number.isInteger(graceDays) || (graceDays as number) < 1 || (graceDays as number) > PHIS_BILLING_DUNNING_GRACE_DAYS_MAX) {
    invalid(`${field}.graceDays is a whole number of days, 1 to ${PHIS_BILLING_DUNNING_GRACE_DAYS_MAX}.`);
  }
  if (!isRecord(value.fees) || Object.keys(value.fees).length > 20) return invalid(`${field}.fees is { <currency>: "<minor units>" } for at most 20 currencies.`);
  const fees: Record<string, string> = {};
  for (const [currency, minor] of Object.entries(value.fees)) {
    if (!Object.hasOwn(PHIS_PAYMENT_CURRENCY_EXPONENTS, currency)) invalid(`${field}.fees names ${JSON.stringify(currency)}, which is no currency a payment accepts.`);
    if (typeof minor !== "string" || !MINOR.test(minor)) invalid(`${field}.fees.${currency} is a whole number of minor units as a string.`);
    // A fee of nothing is no fee: kept as none, so "a currency without one is charged nothing" stays the one rule.
    if (minor !== "0") fees[currency] = minor as string;
  }
  const flags = value.flags;
  if (!Number.isInteger(flags) || (flags as number) < 0 || ((flags as number) & ~LEVEL_FLAGS) !== 0) invalid(`${field}.flags are bits of Disabled (1) and Interest (2).`);
  if (index > 0 && ((flags as number) & PhisBillingDunningLevelFlag.Disabled) !== 0) invalid(`${field}: only the payment reminder (the first level) can be switched off.`);
  return { graceDays: graceDays as number, fees, delivery: readChannel(value.delivery, `${field}.delivery`, true), flags: flags as number };
}

/**
 * The settings as staff write them (`PUT /api/site/accounting/billing-settings`), checked for their shape;
 * whether the series exists and numbers reminders is the caller's to check against the Site.
 */
export function readPhisBillingSettingsInput(value: unknown): PhisBillingSettingsValue {
  if (!isRecord(value)) return invalid("The body is { version, delivery, dueDays, dunning }.");
  const delivery = readChannel(value.delivery, "delivery", false)!;
  const dueDays = value.dueDays;
  if (!Number.isInteger(dueDays) || (dueDays as number) < 0 || (dueDays as number) > PHIS_BILLING_DUE_DAYS_MAX) {
    invalid(`dueDays is a whole number of days, 0 to ${PHIS_BILLING_DUE_DAYS_MAX}.`);
  }
  const dunning = value.dunning;
  if (!isRecord(dunning)) return invalid("dunning is { series, interestRate, flags, levels }.");
  const flags = dunning.flags;
  if (!Number.isInteger(flags) || (flags as number) < 0 || ((flags as number) & ~DUNNING_FLAGS) !== 0) invalid("dunning.flags are bits of FeeTaxable (1).");
  const series = dunning.series;
  if (series !== null && (typeof series !== "string" || !SERIES_KEY.test(series))) invalid("dunning.series is the key of a number series, or null.");
  const rate = dunning.interestRate;
  if (rate !== null && (typeof rate !== "string" || !RATE.test(rate) || Number(rate) <= 0 || Number(rate) > 100)) {
    invalid("dunning.interestRate is a yearly rate in percent as a decimal string (\"5\", \"9.12\"), more than 0 and at most 100, or null.");
  }
  if (!Array.isArray(dunning.levels) || dunning.levels.length !== PHIS_BILLING_DUNNING_LEVELS) {
    invalid(`dunning.levels are exactly ${PHIS_BILLING_DUNNING_LEVELS}: the payment reminder, the first and the final reminder.`);
  }
  return {
    delivery, dueDays: dueDays as number,
    dunning: { series: series as string | null, interestRate: rate as string | null, flags: flags as number, levels: (dunning.levels as unknown[]).map(readLevel) },
  };
}

/** A reminder of the invoice as the step reads it. */
export type PhisBillingDunningReminderFacts = {
  level: number;
  status: "pending" | "available" | "voided" | "failed";
  dueAt: string | null;
  delivery: PhisBillingDocumentDelivery | null | undefined;
};

export type PhisBillingDunningStep =
  | { action: "wait"; reason: "not-due" | "not-sent" | "pending" }
  | { action: "remind"; level: number }
  | { action: "end" };

/**
 * Where an open invoice past its due date stands. `wait` while the invoice or its latest reminder has not gone
 * out, a reminder is still being made, or the latest period has not passed; `remind` with the next level
 * (the first one skipped where it is switched off) once it has; `end` once the period of the last level, or
 * of a reminder issued past it, has passed.
 */
export function phisBillingNextDunningStep(input: {
  now: number;
  invoice: { dueAt: string | null; delivery: PhisBillingDocumentDelivery | null | undefined };
  reminders: readonly PhisBillingDunningReminderFacts[];
  firstLevelDisabled: boolean;
}): PhisBillingDunningStep {
  if (input.invoice.delivery && input.invoice.delivery.at === null) return { action: "wait", reason: "not-sent" };
  const counted = input.reminders.filter(reminder => reminder.status !== "voided");
  if (counted.some(reminder => reminder.status !== "available")) return { action: "wait", reason: "pending" };
  const latest = counted.reduce<PhisBillingDunningReminderFacts | null>((top, reminder) => top === null || reminder.level >= top.level ? reminder : top, null);
  if (latest?.delivery && latest.delivery.at === null) return { action: "wait", reason: "not-sent" };
  const deadline = latest ? latest.dueAt : input.invoice.dueAt;
  if (deadline === null || Date.parse(deadline) > input.now) return { action: "wait", reason: "not-due" };
  const level = latest?.level ?? 0;
  if (level >= PHIS_BILLING_DUNNING_LEVELS) return { action: "end" };
  const next = level + 1 === 1 && input.firstLevelDisabled ? 2 : level + 1;
  return { action: "remind", level: next };
}

const DAY_MS = 86_400_000;

/**
 * Simple interest on what is overdue for the whole days from `from` to `to`, at `ratePercent` a year of 365
 * days, rounded half up to a minor unit; 0 for no whole day.
 */
export function phisBillingInterestMinor(openMinor: bigint, ratePercent: string, from: number, to: number): bigint {
  const days = Math.floor((to - from) / DAY_MS);
  if (days <= 0 || openMinor <= BigInt(0)) return BigInt(0);
  const [whole, fraction = ""] = ratePercent.split(".");
  const rate = BigInt(`${whole}${fraction.padEnd(4, "0")}`);
  const divisor = BigInt(100 * 10_000 * 365);
  const numerator = openMinor * rate * BigInt(days);
  return (numerator * BigInt(2) + divisor) / (divisor * BigInt(2));
}

/** An amount of minor units as a payment code prints it: `1234.50` for an exponent of 2. */
function decimalAmount(minor: bigint, exponent: number): string {
  if (exponent === 0) return minor.toString();
  const digits = minor.toString().padStart(exponent + 1, "0");
  return `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}

/**
 * The invoice's payment code for the amount a reminder asks for (what is open plus what the reminder
 * charges): the same creditor, reference and message, the amount replaced -- field 19 of a Swiss QR bill,
 * line 8 of an EPC code. `null` where the invoice has none, or where the amount does not fit the scheme.
 */
export function phisBillingPaymentCodeForAmount(code: PhisBillingPaymentCode | null, minor: bigint, currency: string): PhisBillingPaymentCode | null {
  if (!code) return null;
  const exponent = PHIS_PAYMENT_CURRENCY_EXPONENTS[currency as keyof typeof PHIS_PAYMENT_CURRENCY_EXPONENTS];
  if (exponent === undefined) return null;
  const separator = code.payload.includes("\r\n") ? "\r\n" : "\n";
  const lines = code.payload.split(/\r?\n/u);
  const amount = decimalAmount(minor, exponent);
  if (code.scheme === "swiss-qr-bill") {
    // 0.01 to 999999999.99 (Swiss Payment Standards); the amount is field 19.
    if (minor < BigInt(1) || minor > BigInt("99999999999") || lines.length < 31) return null;
    lines[18] = amount;
  } else if (code.scheme === "epc-qr") {
    // EUR0.01 to EUR999999999.99 (EPC069-12); the amount is line 8.
    if (minor < BigInt(1) || minor > BigInt("99999999999") || lines.length < 8) return null;
    lines[7] = `${currency}${amount}`;
  } else {
    return null;
  }
  return { scheme: code.scheme, payload: lines.join(separator) };
}

/**
 * What Accounting proposes per country of the seller, never applied by itself: staff take it over, change it
 * or leave it (owner, 2026-12-07). Fees per level in the country's currency (payment reminder, first, final
 * reminder), the yearly interest rate where the law states a fixed one, and where it comes from. To be
 * confirmed by the merchant's fiduciary; a law that ties the rate to a reference rate leaves it `null`.
 */
export type PhisBillingDunningSuggestion = {
  country: string;
  currency: string;
  fees: [string, string, string];
  interestRate: string | null;
  /** `PhisBillingDunningFlag` as the country's law suggests them: `FeeTaxable` where a reminder fee carries VAT. */
  dunningFlags: number;
  note: string;
};

export const PHIS_BILLING_DUNNING_SUGGESTIONS: readonly PhisBillingDunningSuggestion[] = Object.freeze([
  { country: "CH", currency: "CHF", fees: ["0", "2000", "3000"], interestRate: "5", dunningFlags: PhisBillingDunningFlag.FeeTaxable,
    note: "Default interest 5 % a year (Art. 104 CO). Reminder fees only where the terms agreed them; they carry VAT." },
  { country: "LI", currency: "CHF", fees: ["0", "2000", "3000"], interestRate: "5", dunningFlags: PhisBillingDunningFlag.FeeTaxable,
    note: "Default interest 5 % a year (Liechtenstein ABGB). Reminder fees only where the terms agreed them; they carry VAT." },
  { country: "DE", currency: "EUR", fees: ["0", "250", "500"], interestRate: null, dunningFlags: 0,
    note: "Default interest 5 points above the base rate for consumers, 9 points for businesses (§ 288 BGB); towards businesses a lump sum of EUR 40 (§ 288 (5) BGB). Fees: actual costs only." },
  { country: "AT", currency: "EUR", fees: ["0", "500", "1000"], interestRate: "4", dunningFlags: 0,
    note: "Default interest 4 % a year for consumers (§ 1000 ABGB); between businesses 9.2 points above the base rate (§ 456 UGB) and EUR 40 (§ 458 UGB)." },
]);

/**
 * A place in the walk of `billing.dunning`: the candidates' order -- Site, due date, id -- of an invoice it
 * looked at. Kept between runs as the job's cursor (`phis.job_states.cursor`).
 */
export type PhisBillingDunningPosition = { siteId: number; dueAt: string; id: string };

const DUNNING_POSITION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The order of the candidates (`listPhisBillingDunningCandidates`): Site, then due date, then id. */
export function comparePhisBillingDunningPositions(a: PhisBillingDunningPosition, b: PhisBillingDunningPosition) {
  if (a.siteId !== b.siteId) return a.siteId - b.siteId;
  const due = Date.parse(a.dueAt) - Date.parse(b.dueAt);
  if (due !== 0) return due;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The job's cursor as it wrote it, or null; anything else throws rather than starting over unseen. */
export function readPhisBillingDunningCursor(value: unknown): PhisBillingDunningPosition | null {
  if (value === null) return null;
  const record = typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const keys = record ? Object.keys(record).sort().join(",") : "";
  if (!record || keys !== "dueAt,id,siteId" || typeof record.siteId !== "number" || !Number.isInteger(record.siteId)
    || typeof record.dueAt !== "string" || Number.isNaN(Date.parse(record.dueAt)) || typeof record.id !== "string" || !DUNNING_POSITION_ID.test(record.id)) {
    throw new Error("The cursor of billing.dunning (phis.job_states) is not { siteId, dueAt, id }.");
  }
  return { siteId: record.siteId, dueAt: record.dueAt, id: record.id };
}

/**
 * How far one run of `billing.dunning` walked. It begins after `start` (where the run before stopped, or at the
 * beginning), goes to the end of the candidates and on from the beginning (`wrapped`) up to `start` again, and
 * stops there (`complete`) or at its limit or signal.
 */
export type PhisBillingDunningWalk = {
  start: PhisBillingDunningPosition | null;
  wrapped: boolean;
  complete: boolean;
  /** The last candidate looked at before the wrap, and after it; null where none was. */
  lastBefore: PhisBillingDunningPosition | null;
  lastAfter: PhisBillingDunningPosition | null;
};

/**
 * Whether the run looked at every candidate of a Site -- the Sites a notice of the run may be resolved for.
 * Those it walked past: between where it began and the Site of the last candidate it looked at, the ends
 * excluded, since it began within the first and may have stopped within the last; after a wrap, every Site
 * after the start and before the last one again. A run that came round looked at every Site. A Site without
 * any candidate is seen where the walk passed its place.
 */
export function phisBillingDunningSawSite(walk: PhisBillingDunningWalk, siteId: number) {
  if (walk.complete) return true;
  const from = walk.start?.siteId ?? Number.NEGATIVE_INFINITY;
  if (walk.wrapped) return siteId > from || siteId < (walk.lastAfter?.siteId ?? Number.NEGATIVE_INFINITY);
  return siteId > from && siteId < (walk.lastBefore?.siteId ?? Number.NEGATIVE_INFINITY);
}
