import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import type { PhisPaymentTaxCategory } from "@phis/contracts/payments";
import {
  PhisTaxRateFlag, PhisTaxRateSourceFeatureFlag, type PhisTaxRateReport, type PhisTaxRateSourceProbe, type PhisTaxRateSourceV1,
} from "@phis/contracts/taxes";
import {
  findPendingPhisTaxRateChange, listPhisTaxRateSources, listPhisTaxSourcedRates, markPhisTaxRatesChecked, markPhisTaxRatesSilent, recordPhisTaxRateSourceProbe,
  writePhisTaxRateSyncRun, type PhisStoredTaxRate,
} from "../../db/taxes.mts";
import { withPoolTransaction } from "../db-transaction.ts";
import { PHIS_TAX_CALL_TIMEOUT_MS, PHIS_TAX_RATES_LOOKAHEAD_DAYS, PHIS_TAX_RATES_REPORT_BATCH } from "../constants/taxes.ts";
import { parsePhisTaxRate } from "./arithmetic.ts";
import { proposePhisTaxRateChangeIn } from "./rate-table.ts";
import { addPhisTaxDays, phisTaxDateIn, validatePhisTaxRateReports, validatePhisTaxRateRow, validatePhisTaxRateSourceProbe, type PhisTaxRateRowDraft } from "./validation.ts";
import type { PhisTaxRateSourceRecord } from "./types.ts";

/**
 * The Core job `taxes.rates.sync` and its "Check now" (TAXES.md section 6.1, owner decision 11). Rate sources
 * are Add-ons of the service kind `tax-rates`; the Site's administrator orders all of them in one list. For
 * every `Sourced` row Core asks the sources in that order: per jurisdiction and category the first source
 * that covers it and reports a rate decides; one that answers `unknown` leaves the pair to the next, which
 * fills only what the earlier ones lack. A source that covers a pair and cannot answer at all blocks it for
 * this run -- a later source does not stand in for it, so a source's priority never flips with its
 * availability. What differs from the row becomes a proposed change a person confirms; nothing of the table
 * changes here. A source is never asked during a checkout.
 */

type Pair = { jurisdiction: string; category: PhisPaymentTaxCategory };
const pairKey = (pair: Pair) => `${pair.jurisdiction}|${pair.category}`;

export type PhisTaxRateSyncResult = {
  date: string;
  sources: { key: string; outcome: "answered" | "failed" | "not-asked"; message?: string }[];
  /** Rows a source confirmed as they stand. */
  checked: number;
  /** Proposals written for a person to confirm. */
  proposed: number;
  /** Differences already pending as the same proposal, or held by a person's own pending proposal. */
  pending: number;
  /** Rows no source answered for. */
  silent: number;
  /** Pairs a source that covers them could not answer this run. */
  blocked: number;
  /** `Sourced` rows of category `*`, which no source is asked about. */
  unasked: number;
};

/** Whether a source's recorded coverage names the pair's country (its jurisdiction's first two letters) with the category. */
export function phisTaxSourceCovers(probe: PhisTaxRateSourceProbe | null, pair: Pair) {
  return !!probe?.coverage.some(entry => entry.country === pair.jurisdiction.slice(0, 2) && entry.categories.includes(pair.category));
}

/**
 * Asks the sources in their order for the pairs, first match wins. `answers` are the reported rates per pair
 * with the source that reported them; `blocked` the pairs a covering source failed on; `ahead` what sources
 * that look ahead reported for `aheadDate` about the pairs they decided.
 */
export async function askPhisTaxRateSources(input: {
  sources: readonly { record: PhisTaxRateSourceRecord; source: PhisTaxRateSourceV1 | null; probe: PhisTaxRateSourceProbe | null }[];
  pairs: readonly Pair[];
  date: string;
  aheadDate: string;
  signal: () => AbortSignal;
  failed?: (source: PhisTaxRateSourceRecord, error: unknown) => void;
}) {
  const open = new Map(input.pairs.map(pair => [pairKey(pair), pair]));
  const answers = new Map<string, { sourceKey: string; report: PhisTaxRateReport }>();
  const ahead = new Map<string, { sourceKey: string; report: PhisTaxRateReport }>();
  const blocked = new Set<string>();
  const outcomes: PhisTaxRateSyncResult["sources"] = [];
  // Per category, the jurisdictions that need it: so every pair a call asks about is one the source covers.
  const ask = async (source: PhisTaxRateSourceV1, pairs: Pair[], date: string) => {
    const reports: PhisTaxRateReport[] = [];
    const byCategory = new Map<PhisPaymentTaxCategory, string[]>();
    for (const pair of pairs) byCategory.set(pair.category, [...(byCategory.get(pair.category) ?? []), pair.jurisdiction]);
    for (const [category, all] of byCategory) {
      for (let start = 0; start < all.length; start += PHIS_TAX_RATES_REPORT_BATCH) {
        const jurisdictions = all.slice(start, start + PHIS_TAX_RATES_REPORT_BATCH);
        const answer = await source.reportRates({ jurisdictions, categories: [category], date, signal: input.signal() });
        reports.push(...validatePhisTaxRateReports(answer, jurisdictions.map(jurisdiction => ({ jurisdiction, category }))));
      }
    }
    return reports;
  };
  for (const entry of input.sources) {
    const covered = [...open.values()].filter(pair => phisTaxSourceCovers(entry.probe, pair));
    if (covered.length === 0) { outcomes.push({ key: entry.record.key, outcome: "not-asked" }); continue; }
    if (!entry.source) {
      for (const pair of covered) { open.delete(pairKey(pair)); blocked.add(pairKey(pair)); }
      outcomes.push({ key: entry.record.key, outcome: "failed", message: "The source could not be reached or described itself in a shape Core does not take." });
      continue;
    }
    let reports: PhisTaxRateReport[];
    try { reports = await ask(entry.source, covered, input.date); }
    catch (error) {
      input.failed?.(entry.record, error);
      for (const pair of covered) { open.delete(pairKey(pair)); blocked.add(pairKey(pair)); }
      outcomes.push({ key: entry.record.key, outcome: "failed", message: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const decided: Pair[] = [];
    for (const report of reports) {
      if (report.outcome !== "reported") continue;
      const key = pairKey(report);
      answers.set(key, { sourceKey: entry.record.key, report });
      decided.push(open.get(key)!);
      open.delete(key);
    }
    outcomes.push({ key: entry.record.key, outcome: "answered" });
    if (decided.length > 0 && entry.probe && (entry.probe.flags & PhisTaxRateSourceFeatureFlag.LooksAhead) !== 0) {
      // A look ahead that fails costs nothing: today's answers stand, the change is seen when it applies.
      try { for (const report of await ask(entry.source, decided, input.aheadDate)) if (report.outcome === "reported") ahead.set(pairKey(report), { sourceKey: entry.record.key, report }); }
      catch (error) { input.failed?.(entry.record, error); }
    }
  }
  return { answers, ahead, blocked, silent: new Set(open.keys()), outcomes };
}

function differs(row: PhisStoredTaxRate, report: PhisTaxRateReport) {
  return parsePhisTaxRate(report.rate) !== row.rateMilli || report.taxability !== row.taxability;
}

function proposalOf(row: PhisStoredTaxRate, report: PhisTaxRateReport): PhisTaxRateRowDraft {
  return validatePhisTaxRateRow({ country: row.country, region: row.region, category: row.category, taxability: report.taxability, rate: report.rate,
    jurisdiction: row.jurisdiction, label: report.label ?? row.label, flags: row.flags });
}

/**
 * One run for one Site: probe every source, ask them in order, then in one transaction confirm the rows that
 * agree (`checked_at`), mark the rows nobody answered for as silent, and write a proposal for each row that
 * differs -- dated the day it was seen, or for a source that looks ahead the day it was asked about. A
 * pending proposal a person made is never superseded by a source; the same proposal is not written twice.
 */
export async function syncPhisTaxRates(input: {
  pool: Pool; siteId: number; timeZone: string; now?: Date; signal: AbortSignal;
  resolveSource: (source: PhisTaxRateSourceRecord) => Promise<PhisTaxRateSourceV1>;
  failed?: (source: PhisTaxRateSourceRecord, error: unknown) => void;
}): Promise<PhisTaxRateSyncResult> {
  const date = phisTaxDateIn(input.now ?? new Date(), input.timeZone);
  const aheadDate = addPhisTaxDays(date, PHIS_TAX_RATES_LOOKAHEAD_DAYS);
  const signal = () => AbortSignal.any([input.signal, AbortSignal.timeout(PHIS_TAX_CALL_TIMEOUT_MS)]);
  const records = await listPhisTaxRateSources(input.pool, input.siteId);
  const sources = [];
  for (const record of records) {
    let source: PhisTaxRateSourceV1 | null = null;
    let probe = record.probe;
    try {
      source = await input.resolveSource(record);
      probe = validatePhisTaxRateSourceProbe(await source.probe({ signal: signal() }));
      await recordPhisTaxRateSourceProbe(input.pool, input.siteId, record.key, probe);
    } catch (error) {
      input.failed?.(record, error);
      source = null;
    }
    sources.push({ record, source, probe });
  }
  const rows = await listPhisTaxSourcedRates(input.pool, input.siteId, date, PhisTaxRateFlag.Sourced);
  const asked = rows.filter(row => row.category !== "*");
  const pairs = [...new Map(asked.map(row => [pairKey({ jurisdiction: row.jurisdiction, category: row.category as PhisPaymentTaxCategory }),
    { jurisdiction: row.jurisdiction, category: row.category as PhisPaymentTaxCategory }])).values()];
  const found = pairs.length ? await askPhisTaxRateSources({ sources, pairs, date, aheadDate, signal, failed: input.failed })
    : { answers: new Map(), ahead: new Map(), blocked: new Set<string>(), silent: new Set<string>(), outcomes: sources.map(entry => ({ key: entry.record.key, outcome: "not-asked" as const })) };
  const result: PhisTaxRateSyncResult = { date, sources: found.outcomes, checked: 0, proposed: 0, pending: 0, silent: 0, blocked: 0, unasked: rows.length - asked.length };
  await withPoolTransaction(input.pool, async db => {
    const checked: string[] = [];
    const silent: string[] = [];
    for (const row of asked) {
      const key = pairKey({ jurisdiction: row.jurisdiction, category: row.category as PhisPaymentTaxCategory });
      if (found.blocked.has(key)) { result.blocked += 1; continue; }
      if (found.silent.has(key)) { silent.push(row.id); continue; }
      const today = row.validFrom <= date ? found.answers.get(key) : undefined;
      const later = found.ahead.get(key);
      let change: { report: PhisTaxRateReport; sourceKey: string; on: string; asked: string } | null = null;
      if (today && differs(row, today.report)) change = { ...today, on: date, asked: date };
      else if (later && row.validFrom <= aheadDate && (row.validTo === null || row.validTo >= aheadDate) && differs(row, later.report)) change = { ...later, on: aheadDate, asked: aheadDate };
      if (today && !change) checked.push(row.id);
      if (!change) continue;
      const on = change.on > row.validFrom ? change.on : addPhisTaxDays(row.validFrom, 1);
      if (row.validTo !== null && row.validTo < on) continue;
      const proposal = proposalOf(row, change.report);
      const pending = await findPendingPhisTaxRateChange(db, row.id);
      if (pending && (pending.proposedBy !== "source" || (pending.effectiveOn === on && isDeepStrictEqual(pending.proposal, proposal)))) { result.pending += 1; continue; }
      await proposePhisTaxRateChangeIn(db, input.siteId, row.profileKey,
        { kind: "replace", rateId: row.id, validFrom: on, changes: { taxability: proposal.taxability, rate: proposal.rate, label: proposal.label } },
        { kind: "source", sourceKey: change.sourceKey, answer: { date: change.asked, report: change.report } });
      result.proposed += 1;
    }
    await markPhisTaxRatesChecked(db, checked);
    await markPhisTaxRatesSilent(db, silent);
    result.checked = checked.length;
    result.silent = silent.length;
    await writePhisTaxRateSyncRun(db, input.siteId, result);
  });
  return result;
}
