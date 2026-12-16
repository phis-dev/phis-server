import "server-only";

import { randomUUID } from "node:crypto";

import {
  PhisBillingDocumentFlag, phisBillingOpenMinor, type PhisBillingDocument, type PhisBillingDocumentContent, type PhisBillingDocumentLine,
  type PhisBillingParty,
} from "@phis/contracts/billing";
import { PHIS_PAYMENT_CURRENCY_EXPONENTS } from "@phis/contracts/payments";
import { PhisSiteAddressFlags } from "@phis/contracts/users";
import type { PoolClient } from "pg";

import {
  enqueuePhisBillingDocumentChanged, enqueuePhisBillingRenderTask, findPhisBillingDocumentByIdempotency, insertPhisBillingDocument,
  listPhisBillingDunningCandidates, listPhisBillingDunningInvoices, listPhisBillingRemindersOf, readCurrentPhisBillingAddress, readOpenPhisBillingSeriesByKey,
  readPhisBillingDocument, readPhisBillingRenderer, readPhisBillingRetentionYears, readPhisBillingSettingsRow, takePhisBillingSerial, writePhisBillingDocument,
  writePhisBillingSettingsRow, type PhisBillingAddressEntry, type PhisStoredBillingDocument, type PhisStoredBillingSettings,
} from "@/db/billing.mts";
import { readPhiJobCursor, writePhiJobCursor } from "@/db/job-runs.mts";
import { getSiteIdentityById } from "@/db/sites";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import { PHI_CORE_JOB_OWNER } from "@/lib/constants/jobs";
import { getPool } from "@/lib/db";
import { withPoolTransaction } from "@/lib/db-transaction";
import { PHI_CANONICAL_SOURCE_LOCALE, normalizeLocale } from "@/lib/locale";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { translateWithCache } from "@/lib/translations";

import { settlePhiBillingDunningFailedNotices } from "@/lib/notices/core-conditions";

import { listPhisBillingListeners } from "./capability.ts";
import { phisBillingDeliveryChannel } from "./delivery-rules.ts";
import {
  PHIS_BILLING_REMINDER_FEE_LINE, recordPhisBillingFeeTax, reverseOrphanPhisBillingFeeTaxes, reversePhisBillingFeeTax, type PhisBillingFeeTax,
  type PhisBillingFeeTaxer,
} from "./dunning-tax.ts";
import {
  PHIS_BILLING_DUE_DAYS_DEFAULT, PHIS_BILLING_DUNNING_SUGGESTIONS, PhisBillingDunningFlag, PhisBillingDunningLevelFlag, phisBillingDefaultSettings, phisBillingInterestMinor,
  phisBillingNextDunningStep, phisBillingPaymentCodeForAmount, readPhisBillingSettingsInput, type PhisBillingDunningStep, type PhisBillingSettingsValue,
  comparePhisBillingDunningPositions, phisBillingDunningSawSite, readPhisBillingDunningCursor, type PhisBillingDunningWalk,
} from "./dunning-rules.ts";
import { parsePhisBillingTemplate, phisBillingCalendarOf, phisBillingCounterYear, renderPhisBillingNumber } from "./number-template.ts";
import { phisBillingDerivePaymentState, phisBillingHasPaymentState } from "./payment-state.ts";
import { phisBillingRendererGap } from "./renderer-rules.ts";
import { phisBillingListRows, phisBillingWithRecorderNames } from "./routes.ts";
import { PHIS_BILLING_RETENTION_YEARS_DEFAULT, PhisBillingError, phisBillingRetainUntil, readPhisBillingContent } from "./validation.ts";

/**
 * Core's dunning (PAYMENTS.md, billing documents, dunning; owner, 2026-12-07): every open merchant invoice
 * of every issuer is reminded of by Core itself, level by level as the Site's settings say, so nobody can
 * forget it. The daily Core job `billing.dunning` looks at the invoices past their due date and, under each
 * invoice's row lock, issues the next reminder (`PhisBillingDocumentFlag.IssuedByCore`, numbered from the
 * settings' series, rendered by the Site's renderer, delivered like every document) or, once the last level's
 * period passed, marks it `DunningEnded`. A Site whose settings name no series, or which has no renderer,
 * is not reminded of yet; Accounting says so (`missing`).
 *
 * Also the settings themselves (Accounting > Billing settings) and Accounting's dunning list.
 */

type Db = Pick<PoolClient, "query">;

/** The settings as Accounting reads them: the values, what keeps the dunning from running, the countries' suggestions. */
export type PhisBillingSettingsView = {
  delivery: PhisBillingSettingsValue["delivery"];
  /** The Site's payment term for invoices in days, 0 to 90 (30 until saved). */
  dueDays: number;
  dunning: {
    series: string | null;
    interestRate: string | null;
    /** `PhisBillingDunningFlag`: 1 = FeeTaxable. */
    flags: number;
    levels: (PhisBillingSettingsValue["dunning"]["levels"][number] & { level: number })[];
  };
  /** What Core's dunning still needs before it runs: `series` (an open series of the key that numbers reminders), `renderer`. */
  missing: ("series" | "renderer")[];
  suggestions: typeof PHIS_BILLING_DUNNING_SUGGESTIONS;
  /** 0 while the Site never saved any; the version a write names. */
  version: number;
  updatedAt: string | null;
};

function valueOf(stored: PhisStoredBillingSettings | null): PhisBillingSettingsValue {
  if (!stored) return phisBillingDefaultSettings();
  return {
    delivery: stored.deliveryChannel, dueDays: stored.dueDays,
    dunning: { series: stored.dunningSeriesKey, interestRate: stored.dunningInterestRate, flags: stored.dunningFlags, levels: stored.dunningLevels },
  };
}

/** Whether the settings' series is an open one of the Site that numbers reminders. */
async function seriesReady(db: Db, siteId: number, key: string | null) {
  if (key === null) return false;
  const series = await readOpenPhisBillingSeriesByKey(db, siteId, key);
  return series !== null && series.kinds.includes("reminder");
}

async function viewOf(db: Db, siteId: number, stored: PhisStoredBillingSettings | null): Promise<PhisBillingSettingsView> {
  const value = valueOf(stored);
  const missing: PhisBillingSettingsView["missing"] = [];
  if (!await seriesReady(db, siteId, value.dunning.series)) missing.push("series");
  if (!await readPhisBillingRenderer(db, siteId)) missing.push("renderer");
  return {
    delivery: value.delivery, dueDays: value.dueDays,
    dunning: { ...value.dunning, levels: value.dunning.levels.map((level, index) => ({ level: index + 1, ...level })) },
    missing, suggestions: PHIS_BILLING_DUNNING_SUGGESTIONS, version: stored?.version ?? 0, updatedAt: stored?.updatedAt ?? null,
  };
}

/** The Site's payment term in days (`billing:v1` `terms`): what it saved, 30 until it did. */
export async function readPhisBillingDueDays(siteId: number): Promise<number> {
  return (await readPhisBillingSettingsRow(getPool(), siteId))?.dueDays ?? PHIS_BILLING_DUE_DAYS_DEFAULT;
}

/** `GET /api/site/accounting/billing-settings`. */
export async function readPhisBillingSettings(siteId: number): Promise<PhisBillingSettingsView> {
  return viewOf(getPool(), siteId, await readPhisBillingSettingsRow(getPool(), siteId));
}

/**
 * `PUT /api/site/accounting/billing-settings`: `{ version, delivery, dueDays, dunning }` over the version read; the
 * series, where named, an open one of the Site that numbers reminders. Refused (`invalid_state`) where
 * somebody saved in between.
 */
export async function savePhisBillingSettings(staff: { siteId: number; actorUserId: number }, input: unknown): Promise<PhisBillingSettingsView> {
  const version = input && typeof input === "object" ? (input as Record<string, unknown>).version : undefined;
  if (!Number.isInteger(version) || (version as number) < 0) throw new PhisBillingError("invalid_input", "version is the version the settings were read at (0 for none saved).");
  const value = readPhisBillingSettingsInput(input);
  return withPoolTransaction(getPool(), async db => {
    if (value.dunning.series !== null && !await seriesReady(db, staff.siteId, value.dunning.series)) {
      throw new PhisBillingError("invalid_input", `dunning.series names no open series "${value.dunning.series}" that numbers reminders.`);
    }
    const saved = await writePhisBillingSettingsRow(db, {
      siteId: staff.siteId, deliveryChannel: value.delivery, dueDays: value.dueDays, dunningSeriesKey: value.dunning.series, dunningInterestRate: value.dunning.interestRate,
      dunningFlags: value.dunning.flags, dunningLevels: value.dunning.levels, updatedByUserId: staff.actorUserId,
    }, version as number);
    if (!saved) throw new PhisBillingError("invalid_state", "The billing settings were saved by somebody else in the meantime; read them again.");
    return viewOf(db, staff.siteId, saved);
  });
}

// ---- the run ----

/** Core's words on a reminder, translated into the document's language like Core's mail. */
const WORDS = {
  label: ["Payment reminder", "Reminder", "Final reminder"],
  fee: "Reminder fee",
  interest: "Default interest of %1 % a year on %2 from %3 to %4",
} as const;

function translator(locale: string) {
  const target = normalizeLocale(locale);
  return (msg: string, ctx: string) => target === PHI_CANONICAL_SOURCE_LOCALE ? Promise.resolve(msg) : translateWithCache({ locale: target, msg, ctx });
}

function money(minor: bigint, currency: string, locale: string) {
  const exponent = PHIS_PAYMENT_CURRENCY_EXPONENTS[currency as keyof typeof PHIS_PAYMENT_CURRENCY_EXPONENTS] ?? 2;
  const value = Number(minor) / 10 ** exponent;
  try { return new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent }).format(value); }
  catch { return `${currency} ${value.toFixed(exponent)}`; }
}

function day(instant: number, locale: string, timeZone: string) {
  try { return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone }).format(new Date(instant)); }
  catch { return new Date(instant).toISOString().slice(0, 10); }
}

/** The buyer as the current version of their address entry prints it; the invoice's own buyer where there is none. */
function buyerOf(address: PhisBillingAddressEntry | null, printed: PhisBillingParty | null): PhisBillingParty | null {
  if (!address) return printed;
  const lines = [...(address.companyName ? [address.name] : []), address.line1, ...(address.line2 ? [address.line2] : []), ...(address.region ? [address.region] : [])];
  return { name: address.companyName ?? address.name, addressLines: lines, postalCode: address.postalCode, city: address.city, country: address.country,
    taxId: printed?.taxId ?? null };
}

/** The interest lines' periods of the invoice's reminders so far: interest is charged once for each day. */
function interestFrom(invoice: PhisBillingDocument, reminders: readonly PhisStoredBillingDocument[]): number {
  let from = Date.parse(invoice.dueAt!);
  for (const reminder of reminders) {
    if (reminder.record.status === "voided") continue;
    for (const line of reminder.record.content?.lines ?? []) {
      if (line.kind === "interest" && line.servicePeriod) from = Math.max(from, Date.parse(line.servicePeriod.to));
    }
  }
  return from;
}

/**
 * What the dunning did with one invoice. `blocked`: a reminder was due and Core could not issue it -- no open
 * series numbers reminders, no renderer, content or renderer refusing it, a fee's tax not recorded -- which
 * `billing-dunning-failed` tells Accounting. `skipped`: nothing to remind of (paid, voided, ended meanwhile, or
 * the level's reminder withdrawn by staff).
 */
export type PhisBillingDunningOutcome = "reminded" | "ended" | "waiting" | "skipped" | "blocked";

/** The invoice as the dunning reads it, and the step it is at; `null` where it is none to remind of. */
async function judge(db: Db, siteId: number, invoiceId: string, now: Date, lock: boolean) {
  const settings = await readPhisBillingSettingsRow(db, siteId);
  if (!settings?.dunningSeriesKey) return null;
  const invoice = await readPhisBillingDocument(db, siteId, invoiceId, lock);
  const record = invoice?.record;
  if (!invoice || !record || record.kind !== "invoice" || record.source.kind !== "addon" || record.status !== "available" || record.dueAt === null
    || (record.flags & (PhisBillingDocumentFlag.Voided | PhisBillingDocumentFlag.DunningEnded)) !== 0 || record.writtenOff
    || (record.paymentState?.state !== "open" && record.paymentState?.state !== "partially-paid")) {
    return null;
  }
  const reminders = await listPhisBillingRemindersOf(db, siteId, [record.id]);
  const step = phisBillingNextDunningStep({
    now: now.getTime(), invoice: { dueAt: record.dueAt, delivery: record.delivery },
    reminders: reminders.map(reminder => ({ level: reminder.record.content?.reminder?.level ?? 0, status: reminder.record.status, dueAt: reminder.record.dueAt,
      delivery: reminder.record.delivery })),
    firstLevelDisabled: ((settings.dunningLevels[0]?.flags ?? 0) & PhisBillingDunningLevelFlag.Disabled) !== 0,
  });
  return { settings, invoice, reminders, step };
}

/** The fee a level charges in the invoice's currency; 0 for none. */
function feeOf(settings: PhisStoredBillingSettings, level: number, currency: string) {
  return BigInt(settings.dunningLevels[level - 1]?.fees[currency] ?? "0");
}

/**
 * One invoice: judged, and either left, reminded of at the next level, or marked `DunningEnded` -- the write
 * under the invoice's row lock, judged again there. Where the level charges a fee and the Site's fee carries
 * VAT (`FeeTaxable`), the fee's tax is recorded first (`recordPhisBillingFeeTax`), since a tax service cannot
 * be asked inside the transaction; where the reminder is then not written -- judged otherwise under the lock,
 * not issuable, or the write failing -- that tax is reversed in full in the same run, and what cannot be is
 * reversed by the next run (`reverseOrphanPhisBillingFeeTaxes`): no recorded tax stays without its document. Safe to run twice: a level is issued
 * once (its idempotency key), and the step after it waits for that reminder's own period.
 */
export async function dunPhisBillingInvoice(siteId: number, invoiceId: string, now: Date, deps: { feeTax?: PhisBillingFeeTaxer; signal?: AbortSignal } = {})
: Promise<{ outcome: PhisBillingDunningOutcome; documentId?: string }> {
  const site = await getSiteIdentityById(siteId);
  if (!site) return { outcome: "skipped" };
  const listeners = listPhisBillingListeners();
  const planned = await judge(getPool(), siteId, invoiceId, now, false);
  if (!planned) return { outcome: "skipped" };
  if (planned.step.action === "wait") return { outcome: "waiting" };
  let feeTax: PhisBillingFeeTax | null = null;
  if (planned.step.action === "remind") {
    const level = planned.step.level;
    const content = planned.invoice.record.content!;
    const fee = feeOf(planned.settings, level, content.currency);
    if (fee > BigInt(0) && (planned.settings.dunningFlags & PhisBillingDunningFlag.FeeTaxable) !== 0) {
      try {
        feeTax = await (deps.feeTax ?? recordPhisBillingFeeTax)({
          siteId, siteKey: site.key, invoice: planned.invoice.record, level, feeMinor: fee, description: await translator(content.locale)(WORDS.fee, "billing reminder line"),
          now, signal: deps.signal ?? AbortSignal.timeout(60_000),
        });
      } catch (error) {
        logRuntimeEvent("warn", "billing.dunning.fee_tax_failed", {
          message: "Core's dunning could not record the tax of a reminder fee; the invoice is reminded of with the next run.", siteKey: site.key,
          error: normalizeLogThrowable(error), meta: { documentId: invoiceId, level },
        });
        return { outcome: "blocked" };
      }
    }
  }
  let result: { outcome: PhisBillingDunningOutcome; documentId?: string; taxUsed?: boolean };
  try {
    result = await withPoolTransaction(getPool(), async db => {
      const judged = await judge(db, siteId, invoiceId, now, true);
      if (!judged) return { outcome: "skipped" as const };
      const { invoice, reminders, settings, step } = judged;
      const record = invoice.record;
      if (step.action === "wait") return { outcome: "waiting" as const };
      if (step.action === "end") {
        record.flags |= PhisBillingDocumentFlag.DunningEnded;
        record.version += 1;
        await writePhisBillingDocument(db, invoice);
        await enqueuePhisBillingDocumentChanged(db, invoice, listeners);
        return { outcome: "ended" as const, documentId: record.id };
      }
      // Judged otherwise under the lock than before it (paid, another level, other settings): nothing is issued, and a fee tax recorded for it is taken back below.
      const fee = feeOf(settings, step.level, record.content!.currency);
      const taxable = fee > BigInt(0) && (settings.dunningFlags & PhisBillingDunningFlag.FeeTaxable) !== 0;
      if (planned.step.action !== "remind" || planned.step.level !== step.level) return { outcome: "waiting" as const };
      // A taxable fee of an invoice that recorded tax is charged only with its own recorded tax, for this very amount.
      if (taxable && record.taxTransactionId !== null && feeTax?.line.amountMinor !== fee.toString()) return { outcome: "waiting" as const };
      const reminder = await issueReminder(db, { invoice, reminders, level: step.level, settings, now, timeZone: site.timeZone, feeTax: taxable ? feeTax : null });
      if (reminder === "blocked") return { outcome: "blocked" as const };
      if (!reminder) return { outcome: "skipped" as const };
      await enqueuePhisBillingDocumentChanged(db, reminder, listeners);
      return { outcome: "reminded" as const, documentId: reminder.record.id, taxUsed: reminder.record.taxTransactionId !== null };
    });
  } catch (error) {
    await withdrawFeeTax(feeTax, siteId, site.key, deps.signal);
    throw error;
  }
  // Recorded for a reminder that was not written after all: taken back in this run, never left in the ledger.
  if (!result.taxUsed) await withdrawFeeTax(feeTax, siteId, site.key, deps.signal);
  return result.documentId === undefined ? { outcome: result.outcome } : { outcome: result.outcome, documentId: result.documentId };
}

/** Reverses a fee tax this run recorded and did not use; where that fails, the next run's sweep does (logged). */
async function withdrawFeeTax(feeTax: PhisBillingFeeTax | null, siteId: number, siteKey: string, signal: AbortSignal | undefined) {
  if (!feeTax) return;
  try {
    await reversePhisBillingFeeTax({ siteId, siteKey, consumerAddonId: feeTax.consumerAddonId, transactionId: feeTax.transactionId,
      signal: signal ?? AbortSignal.timeout(60_000) });
  } catch (error) {
    logRuntimeEvent("error", "billing.dunning.fee_tax_reversal_failed", {
      message: "A reminder fee's tax recorded for a reminder that was not written could not be reversed now; the next run reverses it.",
      siteKey, error: normalizeLogThrowable(error), meta: { transactionId: feeTax.transactionId },
    });
  }
}

/**
 * The reminder of one level, issued on the merchant's behalf; `blocked` where the Site cannot issue it now (logged),
 * `null` where there is nothing to remind of: nothing open, or the level issued before and withdrawn by staff (a
 * voided reminder keeps its idempotency key), which is their decision and not a failure of the dunning.
 */
async function issueReminder(db: Db, input: {
  invoice: PhisStoredBillingDocument; reminders: readonly PhisStoredBillingDocument[]; level: number; settings: PhisStoredBillingSettings; now: Date; timeZone: string;
  /** The fee's recorded tax where the Site's fee carries VAT and the invoice recorded tax; `null`: the fee is outside-scope. */
  feeTax: PhisBillingFeeTax | null;
}): Promise<PhisStoredBillingDocument | "blocked" | null> {
  const { invoice, settings, level, now, feeTax } = input;
  const record = invoice.record;
  const source = record.source.addonId;
  const idempotencyKey = `phis-dunning:${record.id}:${level}`;
  const skip = (reason: string) => {
    logRuntimeEvent("warn", "billing.dunning.skipped", { message: `Core's dunning did not remind of an invoice: ${reason}`, meta: { siteId: invoice.siteId, documentId: record.id, level } });
    return "blocked" as const;
  };
  if (await findPhisBillingDocumentByIdempotency(db, invoice.siteId, source, idempotencyKey)) {
    logRuntimeEvent("info", "billing.dunning.withdrawn", {
      message: "Core's dunning did not remind of an invoice again: this level was issued before and is withdrawn.",
      meta: { siteId: invoice.siteId, documentId: record.id, level },
    });
    return null;
  }
  const series = await readOpenPhisBillingSeriesByKey(db, invoice.siteId, settings.dunningSeriesKey!, true);
  if (!series || !series.kinds.includes("reminder")) return skip(`no open series "${settings.dunningSeriesKey}" numbers reminders.`);
  const renderer = await readPhisBillingRenderer(db, invoice.siteId);
  if (!renderer) return skip("the Site has no billing renderer selected.");
  const content = record.content!;
  const open = BigInt(phisBillingOpenMinor(record));
  if (open <= BigInt(0)) return null;
  const levelSettings = settings.dunningLevels[level - 1]!;
  const locale = content.locale;
  const translate = translator(locale);
  const lines: PhisBillingDocumentLine[] = [];
  const taxes: PhisBillingDocumentContent["totals"]["taxes"][number][] = [];
  let tax = BigInt(0);
  const fee = feeOf(settings, level, content.currency);
  if (fee > BigInt(0)) {
    const description = await translate(WORDS.fee, "billing reminder line");
    if (feeTax) {
      // As the fee's own recorded tax calculated it: taxable at its rate, or whatever else the calculation answered.
      const line = feeTax.line;
      const lineTax = BigInt(line.taxMinor);
      lines.push({ reference: PHIS_BILLING_REMINDER_FEE_LINE, kind: "fee", description, quantity: "1", unit: null, unitMinor: line.amountMinor, lineMinor: line.amountMinor,
        taxRate: line.rate, taxCategory: line.taxCategory, taxability: line.taxability, servicePeriod: null });
      tax += lineTax;
      const base = feeTax.basis === "final" ? BigInt(line.amountMinor) - lineTax : BigInt(line.amountMinor);
      taxes.push({ rate: line.rate, jurisdiction: line.jurisdiction, taxability: line.taxability,
        base: { currency: content.currency, minor: base.toString() }, tax: { currency: content.currency, minor: lineTax.toString() } });
    } else {
      // Unless the Site's fee carries VAT, it is damages for the delay (Germany, Austria): no tax.
      lines.push({ reference: PHIS_BILLING_REMINDER_FEE_LINE, kind: "fee", description, quantity: "1", unit: null,
        unitMinor: fee.toString(), lineMinor: fee.toString(), taxRate: null, taxCategory: "general", taxability: "outside-scope", servicePeriod: null });
    }
  }
  const rate = settings.dunningInterestRate;
  if (rate !== null && (levelSettings.flags & PhisBillingDunningLevelFlag.Interest) !== 0) {
    const from = interestFrom(record, input.reminders);
    const to = now.getTime();
    const interest = phisBillingInterestMinor(open, rate, from, to);
    if (interest > BigInt(0)) {
      const description = (await translate(WORDS.interest, "billing reminder line")).replace(/%(\d)/gu, (token, digit: string) => (
        { 1: rate, 2: money(open, content.currency, locale), 3: day(from, locale, input.timeZone), 4: day(to, locale, input.timeZone) } as Record<string, string>)[digit] ?? token);
      // Interest is damages everywhere: never any tax.
      lines.push({ reference: "default-interest", kind: "interest", description: description.slice(0, 500), quantity: "1", unit: null,
        unitMinor: interest.toString(), lineMinor: interest.toString(), taxRate: null, taxCategory: "general", taxability: "outside-scope",
        servicePeriod: { from: new Date(from).toISOString(), to: new Date(to).toISOString() } });
    }
  }
  const linesMinor = lines.reduce((sum, line) => sum + BigInt(line.lineMinor), BigInt(0));
  // A tax-inclusive basis prints the lines with their tax; a net one adds it.
  const total = content.basis === "final" ? linesMinor : linesMinor + tax;
  const address = invoice.buyerAddressId === null ? null : await readCurrentPhisBillingAddress(db, invoice.siteId, invoice.buyerAddressId);
  const dueAt = new Date(now.getTime() + levelSettings.graceDays * 86_400_000).toISOString();
  const payment = content.payment;
  const draft: PhisBillingDocumentContent = {
    locale, currency: content.currency, basis: content.basis, seller: content.seller, buyer: buyerOf(address, content.buyer),
    lines, totals: { net: { currency: content.currency, minor: (total - tax).toString() }, taxes, total: { currency: content.currency, minor: total.toString() } },
    servicePeriod: null, notes: null,
    payment: {
      dueAt, reference: payment?.reference ?? null, referenceType: payment?.referenceType ?? "none", iban: payment?.iban ?? null, bic: payment?.bic ?? null,
      // The invoice's code for what is asked now: what is open and what this reminder charges.
      paymentCode: phisBillingPaymentCodeForAmount(payment?.paymentCode ?? null, open + total, content.currency),
      // The issuer's route pays its own invoice, not Core's reminder.
      payRoute: null,
    },
    reminder: { level, openMinor: open.toString() },
  };
  let checked: PhisBillingDocumentContent;
  try { checked = readPhisBillingContent(draft, "reminder"); }
  catch (error) { return skip(error instanceof Error ? error.message : "its content does not hold."); }
  const gap = phisBillingRendererGap(renderer.probe, checked);
  if (gap) return skip(gap);
  const calendar = phisBillingCalendarOf(now, input.timeZone);
  const seriesYear = phisBillingCounterYear(series.reset, calendar);
  const number = renderPhisBillingNumber(parsePhisBillingTemplate(series.template, series.reset), await takePhisBillingSerial(db, series.id, seriesYear), calendar);
  const channel = phisBillingDeliveryChannel({
    kind: "reminder", given: null, byHand: false, addressWantsPaper: address !== null && (address.flags & PhisSiteAddressFlags.PaperDocuments) !== 0,
    levelChannel: levelSettings.delivery, invoiceChannel: record.delivery?.channel ?? null, siteChannel: settings.deliveryChannel, hasSubject: invoice.subjectId !== null,
  });
  const issuedAt = now.toISOString();
  const stored: PhisStoredBillingDocument = {
    siteId: invoice.siteId, subjectId: invoice.subjectId, providerReference: null, seriesId: series.id, seriesYear, storageKey: null, idempotencyKey,
    request: { dunning: { invoiceId: record.id, level } }, voidReason: null, issuedBySubjectId: null, writtenOffBySubjectId: null, writtenOffKey: null,
    buyerAddressId: address?.id ?? invoice.buyerAddressId,
    record: {
      id: randomUUID(), kind: "reminder", number, customerNumber: record.customerNumber, label: await translate(WORDS.label[level - 1] ?? WORDS.label[2], "billing reminder title"),
      issuer: record.issuer, source: record.source, issuedAt, total: { currency: content.currency, minor: total.toString() }, presentment: null,
      status: "pending", file: null, content: checked,
      rendering: { state: "pending", renderer: null, attempts: 0, error: null, nextAttemptAt: issuedAt },
      paymentState: null, settlements: [], writtenOff: null, dueAt, creditedMinor: "0", subject: record.subject, consumerAddonId: record.consumerAddonId,
      // The reminder's own recorded tax, never the invoice's.
      reference: record.reference, payment: null, subscription: null, taxTransactionId: feeTax?.transactionId ?? null, correctsId: record.id, issuedBy: null,
      retainUntil: phisBillingRetainUntil(issuedAt, input.timeZone, await readPhisBillingRetentionYears(db, invoice.siteId, PHIS_BILLING_RETENTION_YEARS_DEFAULT)),
      flags: PhisBillingDocumentFlag.IssuedByCore, createdAt: issuedAt, version: 1,
      delivery: channel === null ? null : { channel, at: null },
    },
  };
  if (phisBillingHasPaymentState("reminder", checked)) stored.record.paymentState = phisBillingDerivePaymentState(stored.record);
  await insertPhisBillingDocument(db, stored);
  await enqueuePhisBillingRenderTask(db, invoice.siteId, stored.record.id);
  return stored;
}

/** The state row of the Core job, whose cursor says where the next run goes on. */
const PHIS_BILLING_DUNNING_JOB = { owner: PHI_CORE_JOB_OWNER, jobId: "billing.dunning", siteId: null } as const;

/**
 * The Core job `billing.dunning`: every candidate invoice (`listPhisBillingDunningCandidates`), page by page,
 * each in its own transaction, until the list or `limit` is done or the signal aborts. One invoice failing is
 * logged and the rest go on. Answers what happened, and the Sites whose events are owed.
 *
 * A run goes on where the one before stopped (the job's cursor, `phis.job_states.cursor`), to the end of the
 * candidates and round from the beginning up to there, so a limit or a signal that cuts runs short never
 * leaves the same invoices last. It keeps where it stopped, or null after it came round.
 */
export async function runPhisBillingDunning(input: { signal: AbortSignal; now?: Date; limit?: number }) {
  const now = input.now ?? new Date();
  const limit = input.limit ?? 5_000;
  const counts: Record<PhisBillingDunningOutcome, number> = { reminded: 0, ended: 0, waiting: 0, skipped: 0, blocked: 0 };
  const siteIds = new Set<number>();
  // Per Site, the invoices a reminder was due for and could not be issued (blocked or failed): `billing-dunning-failed`.
  const failed = new Map<number, number>();
  const fail = (siteId: number) => failed.set(siteId, (failed.get(siteId) ?? 0) + 1);
  // First what an earlier run recorded for a reminder it then did not write and could not take back.
  // By the clock, not the run's business date: an hour is what keeps it clear of a run still writing its reminder.
  await reverseOrphanPhisBillingFeeTaxes(input.signal);
  const start = readPhisBillingDunningCursor(await readPhiJobCursor(getPool(), PHIS_BILLING_DUNNING_JOB));
  const walk: PhisBillingDunningWalk = { start, wrapped: false, complete: false, lastBefore: null, lastAfter: null };
  let after = start;
  let seen = 0;
  walking: while (seen < limit && !input.signal.aborted) {
    const page = await listPhisBillingDunningCandidates(getPool(), now, Math.min(200, limit - seen), after);
    if (page.length === 0) {
      // From the beginning, the end of the list is the whole walk; from a cursor, the walk wraps and ends at it.
      if (start === null || walk.wrapped) { walk.complete = true; break; }
      walk.wrapped = true;
      after = null;
      continue;
    }
    for (const candidate of page) {
      if (input.signal.aborted) break walking;
      // Round again to where the run began: what follows it was looked at before the wrap.
      if (start && walk.wrapped && comparePhisBillingDunningPositions(candidate, start) > 0) { walk.complete = true; break walking; }
      seen += 1;
      if (walk.wrapped) walk.lastAfter = candidate;
      else walk.lastBefore = candidate;
      try {
        const { outcome } = await dunPhisBillingInvoice(candidate.siteId, candidate.id, now);
        counts[outcome] += 1;
        if (outcome === "reminded" || outcome === "ended") siteIds.add(candidate.siteId);
        if (outcome === "blocked") fail(candidate.siteId);
      } catch (error) {
        counts.blocked += 1;
        fail(candidate.siteId);
        logRuntimeEvent("error", "billing.dunning.failed", {
          message: "Core's dunning failed for one invoice; it is looked at again with the next run.",
          error: normalizeLogThrowable(error), meta: { siteId: candidate.siteId, documentId: candidate.id },
        });
      }
    }
    after = page.at(-1)!;
  }
  const last = walk.lastAfter ?? walk.lastBefore;
  await writePhiJobCursor(getPool(), PHIS_BILLING_DUNNING_JOB, walk.complete ? null : last ?? start);
  for (const siteId of siteIds) schedulePhisAddonEventDelivery(siteId);
  // Raised where the run could not remind; resolved for every Site the run looked at whole and met none on.
  await settlePhiBillingDunningFailedNotices(failed, (siteId) => phisBillingDunningSawSite(walk, siteId));
  return { ...counts, siteIds: [...siteIds] };
}

// ---- Accounting's dunning list ----

/**
 * `GET /api/site/accounting/dunning`: the open invoices past their due date, `running` (Core still reminds of
 * them) or `ended` (`DunningEnded`, to be handled by staff), longest overdue first; each with its reminders
 * and, while running, the step Core takes next (`next`: `wait` with the moment it waits for where that is a
 * date, `remind` with the level, or `end`).
 */
export async function listPhisBillingDunning(siteId: number, query: { state: "running" | "ended"; cursor: { dueAt: string; id: string } | null; limit: number; now?: Date }) {
  const now = query.now ?? new Date();
  const page = await listPhisBillingDunningInvoices(getPool(), siteId, { state: query.state, now }, { cursor: query.cursor, limit: query.limit });
  const reminders = await listPhisBillingRemindersOf(getPool(), siteId, page.documents.map(document => document.record.id));
  const settings = await readPhisBillingSettingsRow(getPool(), siteId);
  const firstLevelDisabled = ((settings?.dunningLevels[0]?.flags ?? 0) & PhisBillingDunningLevelFlag.Disabled) !== 0;
  const invoices = await phisBillingWithRecorderNames(siteId, await phisBillingListRows(siteId, page.documents.map(document => document.record)));
  const rows = await Promise.all(page.documents.map(async (document, index) => {
    const own = reminders.filter(reminder => reminder.record.correctsId === document.record.id);
    const counted = own.filter(reminder => reminder.record.status !== "voided");
    const level = counted.reduce((top, reminder) => Math.max(top, reminder.record.content?.reminder?.level ?? 0), 0);
    let next: (PhisBillingDunningStep & { at: string | null }) | null = null;
    if (query.state === "running") {
      const step = phisBillingNextDunningStep({
        now: now.getTime(), invoice: { dueAt: document.record.dueAt, delivery: document.record.delivery },
        reminders: own.map(reminder => ({ level: reminder.record.content?.reminder?.level ?? 0, status: reminder.record.status, dueAt: reminder.record.dueAt,
          delivery: reminder.record.delivery })),
        firstLevelDisabled,
      });
      const latest = counted.filter(reminder => (reminder.record.content?.reminder?.level ?? 0) === level).at(-1);
      next = { ...step, at: step.action === "wait" && step.reason === "not-due" ? (latest ? latest.record.dueAt : document.record.dueAt) : null };
    }
    return {
      invoice: invoices[index]!,
      level: level === 0 ? null : level,
      reminders: await phisBillingListRows(siteId, own.map(reminder => reminder.record)),
      next,
    };
  }));
  return { rows, cursor: page.next ? Buffer.from(`${page.next.dueAt}|${page.next.id}`).toString("base64url") : null };
}

