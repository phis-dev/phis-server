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
import { getSiteIdentityById } from "@/db/sites";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import { getPool } from "@/lib/db";
import { withPoolTransaction } from "@/lib/db-transaction";
import { PHI_CANONICAL_SOURCE_LOCALE, normalizeLocale } from "@/lib/locale";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { translateWithCache } from "@/lib/translations";

import { listPhisBillingListeners } from "./capability.ts";
import { phisBillingDeliveryChannel } from "./delivery-rules.ts";
import {
  PHIS_BILLING_DUNNING_SUGGESTIONS, PhisBillingDunningLevelFlag, phisBillingDefaultSettings, phisBillingInterestMinor,
  phisBillingNextDunningStep, phisBillingPaymentCodeForAmount, readPhisBillingSettingsInput, type PhisBillingDunningStep, type PhisBillingSettingsValue,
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
  dunning: {
    series: string | null;
    interestRate: string | null;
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
    delivery: stored.deliveryChannel,
    dunning: { series: stored.dunningSeriesKey, interestRate: stored.dunningInterestRate, levels: stored.dunningLevels },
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
    delivery: value.delivery,
    dunning: { ...value.dunning, levels: value.dunning.levels.map((level, index) => ({ level: index + 1, ...level })) },
    missing, suggestions: PHIS_BILLING_DUNNING_SUGGESTIONS, version: stored?.version ?? 0, updatedAt: stored?.updatedAt ?? null,
  };
}

/** `GET /api/site/accounting/billing-settings`. */
export async function readPhisBillingSettings(siteId: number): Promise<PhisBillingSettingsView> {
  return viewOf(getPool(), siteId, await readPhisBillingSettingsRow(getPool(), siteId));
}

/**
 * `PUT /api/site/accounting/billing-settings`: `{ version, delivery, dunning }` over the version read; the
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
      siteId: staff.siteId, deliveryChannel: value.delivery, dunningSeriesKey: value.dunning.series, dunningInterestRate: value.dunning.interestRate,
      dunningLevels: value.dunning.levels, updatedByUserId: staff.actorUserId,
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

export type PhisBillingDunningOutcome = "reminded" | "ended" | "waiting" | "skipped";

/**
 * One invoice under its row lock: re-read, judged (`phisBillingNextDunningStep`) and either left, reminded of
 * at the next level, or marked `DunningEnded`. Safe to run twice: a level is issued once (its idempotency
 * key), and the step after it waits for that reminder's own period.
 */
export async function dunPhisBillingInvoice(siteId: number, invoiceId: string, now: Date): Promise<{ outcome: PhisBillingDunningOutcome; documentId?: string }> {
  const site = await getSiteIdentityById(siteId);
  if (!site) return { outcome: "skipped" };
  const listeners = listPhisBillingListeners();
  return withPoolTransaction(getPool(), async db => {
    const settings = await readPhisBillingSettingsRow(db, siteId);
    if (!settings?.dunningSeriesKey) return { outcome: "skipped" as const };
    const invoice = await readPhisBillingDocument(db, siteId, invoiceId, true);
    const record = invoice?.record;
    if (!invoice || !record || record.kind !== "invoice" || record.source.kind !== "addon" || record.status !== "available" || record.dueAt === null
      || (record.flags & (PhisBillingDocumentFlag.Voided | PhisBillingDocumentFlag.DunningEnded)) !== 0 || record.writtenOff
      || (record.paymentState?.state !== "open" && record.paymentState?.state !== "partially-paid")) {
      return { outcome: "skipped" as const };
    }
    const reminders = await listPhisBillingRemindersOf(db, siteId, [record.id]);
    const levels = settings.dunningLevels;
    const step = phisBillingNextDunningStep({
      now: now.getTime(), invoice: { dueAt: record.dueAt, delivery: record.delivery },
      reminders: reminders.map(reminder => ({ level: reminder.record.content?.reminder?.level ?? 0, status: reminder.record.status, dueAt: reminder.record.dueAt,
        delivery: reminder.record.delivery })),
      firstLevelDisabled: ((levels[0]?.flags ?? 0) & PhisBillingDunningLevelFlag.Disabled) !== 0,
    });
    if (step.action === "wait") return { outcome: "waiting" as const };
    if (step.action === "end") {
      record.flags |= PhisBillingDocumentFlag.DunningEnded;
      record.version += 1;
      await writePhisBillingDocument(db, invoice);
      await enqueuePhisBillingDocumentChanged(db, invoice, listeners);
      return { outcome: "ended" as const, documentId: record.id };
    }
    const reminder = await issueReminder(db, { invoice, reminders, level: step.level, settings, now, timeZone: site.timeZone });
    if (!reminder) return { outcome: "skipped" as const };
    await enqueuePhisBillingDocumentChanged(db, reminder, listeners);
    return { outcome: "reminded" as const, documentId: reminder.record.id };
  });
}

/** The reminder of one level, issued on the merchant's behalf; `null` where the Site cannot issue it now (logged). */
async function issueReminder(db: Db, input: {
  invoice: PhisStoredBillingDocument; reminders: readonly PhisStoredBillingDocument[]; level: number; settings: PhisStoredBillingSettings; now: Date; timeZone: string;
}): Promise<PhisStoredBillingDocument | null> {
  const { invoice, settings, level, now } = input;
  const record = invoice.record;
  const source = record.source.addonId;
  const idempotencyKey = `phis-dunning:${record.id}:${level}`;
  const skip = (reason: string) => {
    logRuntimeEvent("warn", "billing.dunning.skipped", { message: `Core's dunning did not remind of an invoice: ${reason}`, meta: { siteId: invoice.siteId, documentId: record.id, level } });
    return null;
  };
  if (await findPhisBillingDocumentByIdempotency(db, invoice.siteId, source, idempotencyKey)) return skip("this level was issued before and is withdrawn.");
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
  const fee = BigInt(levelSettings.fees[content.currency] ?? "0");
  if (fee > BigInt(0)) {
    lines.push({ reference: "reminder-fee", kind: "fee", description: await translate(WORDS.fee, "billing reminder line"), quantity: "1", unit: null,
      unitMinor: fee.toString(), lineMinor: fee.toString(), taxRate: null, taxCategory: "general",
      // A reminder fee is damages for the delay, not a supply: charged without tax (owner's decision to confirm per law).
      taxability: "outside-scope", servicePeriod: null });
  }
  const rate = settings.dunningInterestRate;
  if (rate !== null && (levelSettings.flags & PhisBillingDunningLevelFlag.Interest) !== 0) {
    const from = interestFrom(record, input.reminders);
    const to = now.getTime();
    const interest = phisBillingInterestMinor(open, rate, from, to);
    if (interest > BigInt(0)) {
      const description = (await translate(WORDS.interest, "billing reminder line")).replace(/%(\d)/gu, (token, digit: string) => (
        { 1: rate, 2: money(open, content.currency, locale), 3: day(from, locale, input.timeZone), 4: day(to, locale, input.timeZone) } as Record<string, string>)[digit] ?? token);
      lines.push({ reference: "default-interest", kind: "interest", description: description.slice(0, 500), quantity: "1", unit: null,
        unitMinor: interest.toString(), lineMinor: interest.toString(), taxRate: null, taxCategory: "general", taxability: "outside-scope",
        servicePeriod: { from: new Date(from).toISOString(), to: new Date(to).toISOString() } });
    }
  }
  const charged = lines.reduce((sum, line) => sum + BigInt(line.lineMinor), BigInt(0));
  const address = invoice.buyerAddressId === null ? null : await readCurrentPhisBillingAddress(db, invoice.siteId, invoice.buyerAddressId);
  const dueAt = new Date(now.getTime() + levelSettings.graceDays * 86_400_000).toISOString();
  const payment = content.payment;
  const draft: PhisBillingDocumentContent = {
    locale, currency: content.currency, basis: content.basis, seller: content.seller, buyer: buyerOf(address, content.buyer),
    lines, totals: { net: { currency: content.currency, minor: charged.toString() }, taxes: [], total: { currency: content.currency, minor: charged.toString() } },
    servicePeriod: null, notes: null,
    payment: {
      dueAt, reference: payment?.reference ?? null, referenceType: payment?.referenceType ?? "none", iban: payment?.iban ?? null, bic: payment?.bic ?? null,
      // The invoice's code for what is asked now: what is open and what this reminder charges.
      paymentCode: phisBillingPaymentCodeForAmount(payment?.paymentCode ?? null, open + charged, content.currency),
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
      id: randomUUID(), kind: "reminder", number, label: await translate(WORDS.label[level - 1] ?? WORDS.label[2], "billing reminder title"),
      issuer: record.issuer, source: record.source, issuedAt, total: { currency: content.currency, minor: charged.toString() }, presentment: null,
      status: "pending", file: null, content: checked,
      rendering: { state: "pending", renderer: null, attempts: 0, error: null, nextAttemptAt: issuedAt },
      paymentState: null, settlements: [], writtenOff: null, dueAt, creditedMinor: "0", subject: record.subject, consumerAddonId: record.consumerAddonId,
      reference: record.reference, payment: null, subscription: null, taxTransactionId: null, correctsId: record.id, issuedBy: null,
      retainUntil: phisBillingRetainUntil(calendar.year, await readPhisBillingRetentionYears(db, invoice.siteId, PHIS_BILLING_RETENTION_YEARS_DEFAULT)),
      flags: PhisBillingDocumentFlag.IssuedByCore, createdAt: issuedAt, version: 1,
      delivery: channel === null ? null : { channel, at: null },
    },
  };
  if (phisBillingHasPaymentState("reminder", checked)) stored.record.paymentState = phisBillingDerivePaymentState(stored.record);
  await insertPhisBillingDocument(db, stored);
  await enqueuePhisBillingRenderTask(db, invoice.siteId, stored.record.id);
  return stored;
}

/**
 * The Core job `billing.dunning`: every candidate invoice (`listPhisBillingDunningCandidates`), page by page,
 * each in its own transaction, until the list or `limit` is done or the signal aborts. One invoice failing is
 * logged and the rest go on. Answers what happened, and the Sites whose events are owed.
 */
export async function runPhisBillingDunning(input: { signal: AbortSignal; now?: Date; limit?: number }) {
  const now = input.now ?? new Date();
  const limit = input.limit ?? 5_000;
  const counts: Record<PhisBillingDunningOutcome, number> = { reminded: 0, ended: 0, waiting: 0, skipped: 0 };
  const siteIds = new Set<number>();
  let after: { siteId: number; dueAt: string; id: string } | null = null;
  let seen = 0;
  while (seen < limit && !input.signal.aborted) {
    const page = await listPhisBillingDunningCandidates(getPool(), now, Math.min(200, limit - seen), after);
    if (page.length === 0) break;
    for (const candidate of page) {
      if (input.signal.aborted) break;
      seen += 1;
      try {
        const { outcome } = await dunPhisBillingInvoice(candidate.siteId, candidate.id, now);
        counts[outcome] += 1;
        if (outcome === "reminded" || outcome === "ended") siteIds.add(candidate.siteId);
      } catch (error) {
        counts.skipped += 1;
        logRuntimeEvent("error", "billing.dunning.failed", {
          message: "Core's dunning failed for one invoice; it is looked at again with the next run.",
          error: normalizeLogThrowable(error), meta: { siteId: candidate.siteId, documentId: candidate.id },
        });
      }
    }
    after = page.at(-1)!;
  }
  for (const siteId of siteIds) schedulePhisAddonEventDelivery(siteId);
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

