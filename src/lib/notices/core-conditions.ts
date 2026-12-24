import "server-only";

import {
  PHIS_ADDON_EVENTS_STALL_MINUTES_DEFAULT,
  PhisAddonInstallationFlag,
  readPhisAddonEventDelivery,
  type PhisAddonManifestV1,
} from "@phis/contracts/addon";
import { PHIS_NOTICE_KEY_PATTERN } from "@phis/contracts/notices";

import { readPhiAddonEventBacklog, type PhiAddonEventBacklog } from "@/db/addon-events";
import { readPhisSiteEmailProofUseWithDb } from "@/db/email-proof-limits.mts";
import { readLimitedSiteMediaUseWithDb } from "@/db/media-space-quota.mts";
import { readPhiGivenUpMailCounts } from "@/db/notifications";
import { PHIS_NOTICE_CORE_PROVIDER_ID, listOpenPhisNoticesOfTopic, type PhisStoredNotice } from "@/db/thread-notices";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { getPhisConfigSync } from "@/lib/config";
import { readPhiAddonEventsStallOverride, type PhisConfig } from "@/lib/config-core";
import { getPool } from "@/lib/db";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { resolveSiteBuildUnitName } from "@/lib/site-deployment-config";

import { raisePhiCoreNotice, resolvePhiCoreNotice } from "./raise";

/*
 * Core's notices about conditions its own jobs see across Sites (`core-topics.ts`): event deliveries that
 * stopped, mails given up, dunning that could not remind, a Site's media library close to its limit, and a Site's units ended for lack of memory (raised as the Site reports them).
 * Each is judged by a job that already runs -- one
 * grouped query over the condition and one over the topic's open notices, never a query per request -- and
 * only what changed is written: a raise where a cause appeared or its values moved, a resolve where it
 * cleared. A repeat with the same values is not written, so a condition that holds for hours costs no
 * write every five minutes.
 */

/** What a job decided for one notice cell (Site and key): raise with values, resolve with values. */
export type PhiCoreNoticeCellDecision = {
  siteId: number;
  key: string | null;
  raise?: Record<string, string>;
  resolve?: Record<string, string>;
};

function cellOf(siteId: number, key: string | null) {
  return `${siteId}\u0000${key ?? ""}`;
}

function sameValues(a: Record<string, string>, b: Record<string, string>) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/** The topic's open notices on every Site, by cell. */
export async function readOpenPhiCoreNoticeCells(topic: string): Promise<Map<string, PhisStoredNotice>> {
  const open = await listOpenPhisNoticesOfTopic(getPool(), PHIS_NOTICE_CORE_PROVIDER_ID, topic);
  return new Map(open.map((notice) => [cellOf(notice.siteId, notice.key), notice]));
}

/**
 * Writes what changed: a raise unless the cell is open with the same values, a resolve only of an open one.
 * One cell failing (a limit, a Site gone) is logged (`notice.core_failed`) and the others go on. Answers how
 * many were raised and resolved.
 */
export async function applyPhiCoreNoticeDecisions(
  topic: string,
  open: ReadonlyMap<string, PhisStoredNotice>,
  decisions: readonly PhiCoreNoticeCellDecision[],
) {
  let raised = 0;
  let resolved = 0;
  for (const decision of decisions) {
    const current = open.get(cellOf(decision.siteId, decision.key));
    try {
      if (decision.raise) {
        if (current && sameValues(current.params, decision.raise)) continue;
        await raisePhiCoreNotice({ siteId: decision.siteId, topic, key: decision.key, params: decision.raise });
        raised += 1;
      } else if (decision.resolve && current) {
        await resolvePhiCoreNotice({ siteId: decision.siteId, topic, key: decision.key, params: decision.resolve });
        resolved += 1;
      }
    } catch (error) {
      logRuntimeEvent("error", "notice.core_failed", {
        message: `Core's notice "${topic}" could not be written.`,
        error: normalizeLogThrowable(error),
        meta: { siteId: decision.siteId, topic, key: decision.key },
      });
    }
  }
  return { raised, resolved };
}

function cellKeyOf(open: PhisStoredNotice) {
  return { siteId: open.siteId, key: open.key };
}

/* ------------------------------------------------------------------------------------------------ */
/* addon-events-stalled                                                                              */
/* ------------------------------------------------------------------------------------------------ */

export const PHI_ADDON_EVENTS_STALLED_NOTICE = "addon-events-stalled";

/**
 * How long the oldest owed event of an Add-on may wait on a Site before its delivery counts as stalled, in
 * minutes: the operator's value for that Site and Add-on (`notices.addonEventsStallAfterMinutes`), which
 * replaces the manifest's in either direction; else the manifest's `eventDelivery.stallAfterMinutes`; else
 * `PHIS_ADDON_EVENTS_STALL_MINUTES_DEFAULT` (30: six runs of `addon-events.deliver`, each of which tried it,
 * plus a request's own attempt -- a healthy queue drains in one run, and a handler that is merely slow is cut
 * at 15 seconds and tried again). Both are read strictly: a configuration or a manifest value out of bounds
 * throws rather than reading as the default.
 */
export function resolvePhiAddonEventsStallMinutes(input: {
  config: PhisConfig;
  siteKey: string;
  addonId: string;
  manifest: Pick<PhisAddonManifestV1, "eventDelivery"> | undefined;
}): number {
  const override = readPhiAddonEventsStallOverride(input.config, input.siteKey, input.addonId);
  if (override !== null) return override;
  const { eventDelivery, issues } = readPhisAddonEventDelivery(input.manifest?.eventDelivery);
  if (issues.length > 0) throw new Error(`${input.addonId}: ${issues.join("; ")}`);
  return eventDelivery?.stallAfterMinutes ?? PHIS_ADDON_EVENTS_STALL_MINUTES_DEFAULT;
}

/**
 * The notice key of an Add-on: its id without `@`, the scope's `/` as `:`, anything else the key pattern
 * does not take as `-` (`@acme/Shop~x` -> `acme:shop-x`). The id itself travels as the `addon` value.
 */
export function phiAddonNoticeKey(addonId: string) {
  const key = addonId.replace(/^@/u, "").replace("/", ":").toLowerCase().replace(/[^a-z0-9._:-]/gu, "-").slice(0, 128);
  if (!PHIS_NOTICE_KEY_PATTERN.test(key)) throw new Error(`No notice key can be made of the Add-on id "${addonId}".`);
  return key;
}

/**
 * The decisions for `addon-events-stalled`, pure: an enabled Add-on whose oldest owed event waits longer
 * than its threshold (`stallMinutes`, per Site and Add-on) is raised (with the number waiting and the
 * threshold); an open notice whose Add-on is owed nothing is resolved; an open one still owed something follows
 * the number. An Add-on switched off or not installed here is left as it is: its events wait on purpose until
 * it is switched on again. A cell that cannot be judged -- its threshold or the Add-on's notice key throws --
 * is told to `invalid` and left as it is (an open notice neither follows nor resolves), and the others go on.
 */
export function judgePhiAddonEventsStalled(input: {
  backlog: readonly PhiAddonEventBacklog[];
  open: Iterable<PhisStoredNotice>;
  enabled: (addonId: string) => boolean;
  stallMinutes: (entry: PhiAddonEventBacklog) => number;
  now: Date;
  invalid: (entry: PhiAddonEventBacklog, error: unknown) => void;
}): PhiCoreNoticeCellDecision[] {
  const decisions: PhiCoreNoticeCellDecision[] = [];
  const owed = new Set<string>();
  const notices = [...input.open];
  const open = new Set(notices.map((notice) => cellOf(notice.siteId, notice.key)));
  for (const entry of input.backlog) {
    let key: string;
    let minutes: number;
    try {
      key = phiAddonNoticeKey(entry.addonId);
      owed.add(cellOf(entry.siteId, key));
      if (!input.enabled(entry.addonId)) continue;
      minutes = input.stallMinutes(entry);
    } catch (error) {
      input.invalid(entry, error);
      continue;
    }
    if (entry.oldestAt.getTime() < input.now.getTime() - minutes * 60_000 || open.has(cellOf(entry.siteId, key))) {
      decisions.push({ siteId: entry.siteId, key, raise: { addon: entry.addonId, waiting: String(entry.waiting), minutes: String(minutes) } });
    }
  }
  for (const notice of notices) {
    if (owed.has(cellOf(notice.siteId, notice.key))) continue;
    decisions.push({ ...cellKeyOf(notice), resolve: { addon: notice.params.addon ?? notice.key ?? "" } });
  }
  return decisions;
}

/** After `addon-events.deliver` drained: raises or resolves `addon-events-stalled` where that changed. Never throws. */
export async function settlePhiAddonEventsStalledNotices(now = new Date()) {
  try {
    const [backlog, open] = await Promise.all([readPhiAddonEventBacklog(), readOpenPhiCoreNoticeCells(PHI_ADDON_EVENTS_STALLED_NOTICE)]);
    const installed = getPhisAddonInstalledManifest();
    const config = getPhisConfigSync();
    const decisions = judgePhiAddonEventsStalled({
      backlog,
      open: open.values(),
      enabled: (addonId) => ((installed[addonId]?.flags ?? 0) & PhisAddonInstallationFlag.Enabled) !== 0,
      stallMinutes: (entry) => resolvePhiAddonEventsStallMinutes({
        config, siteKey: entry.siteKey, addonId: entry.addonId, manifest: installed[entry.addonId]?.manifest,
      }),
      now,
      invalid: (entry, error) => logRuntimeEvent("error", "notice.core_failed", {
        message: "The events of one Add-on on one Site could not be judged stalled or not; the others were.",
        error: normalizeLogThrowable(error),
        meta: { topic: PHI_ADDON_EVENTS_STALLED_NOTICE, siteId: entry.siteId, siteKey: entry.siteKey, addonId: entry.addonId },
      }),
    });
    return await applyPhiCoreNoticeDecisions(PHI_ADDON_EVENTS_STALLED_NOTICE, open, decisions);
  } catch (error) {
    logRuntimeEvent("error", "notice.core_failed", {
      message: "The notices of stalled Add-on events could not be judged.",
      error: normalizeLogThrowable(error),
      meta: { topic: PHI_ADDON_EVENTS_STALLED_NOTICE },
    });
    return { raised: 0, resolved: 0 };
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* notifications-undeliverable                                                                       */
/* ------------------------------------------------------------------------------------------------ */

export const PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE = "notifications-undeliverable";
/**
 * How many mails of a Site given up within a day open the notice. One or two are a mistyped address or a
 * full mailbox and stay in the log; three in a day are a pattern. Once open, the notice follows the number
 * down to one and is resolved at zero, so it does not flap around the threshold.
 */
export const PHI_NOTIFICATIONS_UNDELIVERABLE_MIN = 3;

/** The decisions for `notifications-undeliverable`, pure (see `PHI_NOTIFICATIONS_UNDELIVERABLE_MIN`). */
export function judgePhiNotificationsUndeliverable(input: {
  failed: ReadonlyMap<number, number>;
  open: Iterable<PhisStoredNotice>;
}): PhiCoreNoticeCellDecision[] {
  const decisions: PhiCoreNoticeCellDecision[] = [];
  const open = new Set<number>();
  for (const notice of input.open) {
    open.add(notice.siteId);
    const failed = input.failed.get(notice.siteId) ?? 0;
    decisions.push(failed === 0
      ? { siteId: notice.siteId, key: null, resolve: {} }
      : { siteId: notice.siteId, key: null, raise: { failed: String(failed) } });
  }
  for (const [siteId, failed] of input.failed) {
    if (!open.has(siteId) && failed >= PHI_NOTIFICATIONS_UNDELIVERABLE_MIN) {
      decisions.push({ siteId, key: null, raise: { failed: String(failed) } });
    }
  }
  return decisions;
}

/** After `notifications.deliver`: raises or resolves `notifications-undeliverable` where that changed. Never throws. */
export async function settlePhiNotificationsUndeliverableNotices() {
  try {
    const [failed, open] = await Promise.all([readPhiGivenUpMailCounts(), readOpenPhiCoreNoticeCells(PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE)]);
    return await applyPhiCoreNoticeDecisions(
      PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE, open, judgePhiNotificationsUndeliverable({ failed, open: open.values() }),
    );
  } catch (error) {
    logRuntimeEvent("error", "notice.core_failed", {
      message: "The notices of undeliverable mails could not be judged.",
      error: normalizeLogThrowable(error),
      meta: { topic: PHI_NOTIFICATIONS_UNDELIVERABLE_NOTICE },
    });
    return { raised: 0, resolved: 0 };
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* email-proofs-limit-near                                                                           */
/* ------------------------------------------------------------------------------------------------ */

export const PHI_EMAIL_PROOFS_LIMIT_NOTICE = "email-proofs-limit-near";
/** The percentage of the daily limit that opens the notice; open, it follows the number down to the second. */
export const PHI_EMAIL_PROOFS_LIMIT_RAISE_PERCENT = 80;
export const PHI_EMAIL_PROOFS_LIMIT_RESOLVE_PERCENT = 60;

/**
 * The decisions for `email-proofs-limit-near`, pure: the Sites that sent codes in the last 24 hours. `sent` is
 * told rounded down to a tenth of the limit, so an open notice is rewritten a few times at most. No notice for a
 * limit of 0; an open one of a Site that sent nothing or takes nothing is resolved.
 */
export function judgePhiEmailProofsLimit(input: {
  sites: readonly { siteId: number; sent: number; limit: number }[];
  open: Iterable<PhisStoredNotice>;
}): PhiCoreNoticeCellDecision[] {
  const open = new Set([...input.open].map((notice) => notice.siteId));
  const decisions: PhiCoreNoticeCellDecision[] = [];
  const judged = new Set<number>();
  for (const { siteId, sent, limit } of input.sites) {
    judged.add(siteId);
    const percent = open.has(siteId) ? PHI_EMAIL_PROOFS_LIMIT_RESOLVE_PERCENT : PHI_EMAIL_PROOFS_LIMIT_RAISE_PERCENT;
    if (limit > 0 && sent * 100 >= limit * percent) {
      const step = Math.max(1, Math.floor(limit / 10));
      decisions.push({ siteId, key: null, raise: { sent: String(Math.floor(sent / step) * step), limit: String(limit) } });
    } else if (open.has(siteId)) {
      decisions.push({ siteId, key: null, resolve: {} });
    }
  }
  for (const siteId of open) {
    if (!judged.has(siteId)) decisions.push({ siteId, key: null, resolve: {} });
  }
  return decisions;
}

/** After `notifications.deliver`: raises or resolves `email-proofs-limit-near` where that changed. Never throws. */
export async function settlePhiEmailProofsLimitNotices() {
  try {
    const [sites, open] = await Promise.all([
      readPhisSiteEmailProofUseWithDb(getPool()), readOpenPhiCoreNoticeCells(PHI_EMAIL_PROOFS_LIMIT_NOTICE),
    ]);
    return await applyPhiCoreNoticeDecisions(
      PHI_EMAIL_PROOFS_LIMIT_NOTICE, open, judgePhiEmailProofsLimit({ sites, open: open.values() }),
    );
  } catch (error) {
    logRuntimeEvent("error", "notice.core_failed", {
      message: "The notices of Sites close to their limit of confirmation codes could not be judged.",
      error: normalizeLogThrowable(error),
      meta: { topic: PHI_EMAIL_PROOFS_LIMIT_NOTICE },
    });
    return { raised: 0, resolved: 0 };
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* media-site-limit-near                                                                             */
/* ------------------------------------------------------------------------------------------------ */

export const PHI_MEDIA_SITE_LIMIT_NOTICE = "media-site-limit-near";
/** The percentage of the limit in use that opens the notice; open, it follows the figure down to the second. */
export const PHI_MEDIA_SITE_LIMIT_RAISE_PERCENT = 90;
export const PHI_MEDIA_SITE_LIMIT_RESOLVE_PERCENT = 85;

/** A byte figure as a person reads it, in binary units. */
function formatPhiByteCount(bytes: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : Number(value.toFixed(1))} ${units[unit]}`;
}

/**
 * The decisions for `media-site-limit-near`, pure: the Sites with a limit and what they have stored. A limit
 * of 0 takes nothing and counts as full. An open notice of a Site without a limit any more is resolved.
 */
export function judgePhiMediaSiteLimit(input: {
  sites: readonly { siteId: number; quotaBytes: number; usedBytes: number }[];
  open: Iterable<PhisStoredNotice>;
}): PhiCoreNoticeCellDecision[] {
  const open = new Set([...input.open].map((notice) => notice.siteId));
  const decisions: PhiCoreNoticeCellDecision[] = [];
  const limited = new Set<number>();
  for (const { siteId, quotaBytes, usedBytes } of input.sites) {
    limited.add(siteId);
    const percent = quotaBytes === 0 ? 100 : Math.floor((usedBytes / quotaBytes) * 100);
    const threshold = open.has(siteId) ? PHI_MEDIA_SITE_LIMIT_RESOLVE_PERCENT : PHI_MEDIA_SITE_LIMIT_RAISE_PERCENT;
    if (percent >= threshold) {
      decisions.push({ siteId, key: null, raise: { percent: String(percent), limit: formatPhiByteCount(quotaBytes) } });
    } else if (open.has(siteId)) {
      decisions.push({ siteId, key: null, resolve: {} });
    }
  }
  for (const siteId of open) {
    if (!limited.has(siteId)) decisions.push({ siteId, key: null, resolve: {} });
  }
  return decisions;
}

/** After `upload-sessions.prune`: raises or resolves `media-site-limit-near` where that changed. Never throws. */
export async function settlePhiMediaSiteLimitNotices() {
  try {
    const [sites, open] = await Promise.all([
      readLimitedSiteMediaUseWithDb(getPool()), readOpenPhiCoreNoticeCells(PHI_MEDIA_SITE_LIMIT_NOTICE),
    ]);
    return await applyPhiCoreNoticeDecisions(
      PHI_MEDIA_SITE_LIMIT_NOTICE, open, judgePhiMediaSiteLimit({ sites, open: open.values() }),
    );
  } catch (error) {
    logRuntimeEvent("error", "notice.core_failed", {
      message: "The notices of Sites close to their media limit could not be judged.",
      error: normalizeLogThrowable(error),
      meta: { topic: PHI_MEDIA_SITE_LIMIT_NOTICE },
    });
    return { raised: 0, resolved: 0 };
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* billing-dunning-failed                                                                            */
/* ------------------------------------------------------------------------------------------------ */

export const PHI_BILLING_DUNNING_FAILED_NOTICE = "billing-dunning-failed";

/**
 * The decisions for `billing-dunning-failed` after a run of `billing.dunning`, pure: a Site where the run
 * could not remind of some invoices is raised with their number; an open notice of a Site where it met none
 * is resolved -- but only where the run looked at every candidate of the Site (`sawSite`,
 * `phisBillingDunningSawSite`), as a run cut short by its limit or its signal did not reach the Sites after it
 * and may have stopped within the last one. A Site it walked past is settled then, not a whole run later.
 */
export function judgePhiBillingDunningFailed(input: {
  failed: ReadonlyMap<number, number>;
  open: Iterable<PhisStoredNotice>;
  sawSite: (siteId: number) => boolean;
}): PhiCoreNoticeCellDecision[] {
  const decisions: PhiCoreNoticeCellDecision[] = [];
  for (const [siteId, failed] of input.failed) {
    if (failed > 0) decisions.push({ siteId, key: null, raise: { failed: String(failed) } });
  }
  for (const notice of input.open) {
    if ((input.failed.get(notice.siteId) ?? 0) === 0 && input.sawSite(notice.siteId)) {
      decisions.push({ siteId: notice.siteId, key: null, resolve: {} });
    }
  }
  return decisions;
}

/** At the end of a run of `billing.dunning`: raises or resolves `billing-dunning-failed`. Never throws. */
export async function settlePhiBillingDunningFailedNotices(failed: ReadonlyMap<number, number>, sawSite: (siteId: number) => boolean) {
  try {
    const open = await readOpenPhiCoreNoticeCells(PHI_BILLING_DUNNING_FAILED_NOTICE);
    return await applyPhiCoreNoticeDecisions(
      PHI_BILLING_DUNNING_FAILED_NOTICE, open, judgePhiBillingDunningFailed({ failed, open: open.values(), sawSite }),
    );
  } catch (error) {
    logRuntimeEvent("error", "notice.core_failed", {
      message: "The notices of failed dunning could not be judged.",
      error: normalizeLogThrowable(error),
      meta: { topic: PHI_BILLING_DUNNING_FAILED_NOTICE },
    });
    return { raised: 0, resolved: 0 };
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* site-memory-killed                                                                                */
/* ------------------------------------------------------------------------------------------------ */

export const PHI_SITE_MEMORY_KILLED_NOTICE = "site-memory-killed";
/** An open notice is resolved once nothing was raised for this long. */
const PHI_SITE_MEMORY_KILLED_QUIET_MS = 24 * 60 * 60 * 1000;

/** One kill for lack of memory as a Site reports it: `single`, an instance number or `build`, the host, the UTC time. */
export type PhiSiteMemoryKill = { unit: string; host: string; at: string };

function phiSiteUnitName(siteKey: string, unit: string) {
  if (unit === "build") return resolveSiteBuildUnitName(siteKey);
  return unit === "single" ? `phis-site-${siteKey}.service` : `phis-site-${siteKey}@${unit}.service`;
}

/**
 * The kills a Site reported: each is logged (`site.memory.killed`) and raised, oldest first, so a repeat
 * counts up. A notice that cannot be written is logged (`notice.core_failed`): the report is answered ok
 * either way, as the Site would otherwise send it again for ever. Never throws.
 */
export async function raisePhiSiteMemoryKilledNotices(site: { id: number; key: string }, kills: readonly PhiSiteMemoryKill[]) {
  for (const { unit, host, at } of [...kills].sort((a, b) => a.at.localeCompare(b.at))) {
    logRuntimeEvent("error", "site.memory.killed", {
      message: "A process of a Site was ended for lack of memory.",
      siteKey: site.key,
      meta: { siteId: site.id, unit, host, at },
    });
    const key = unit === "build" ? "build" : "instance";
    try {
      await raisePhiCoreNotice({
        siteId: site.id, topic: PHI_SITE_MEMORY_KILLED_NOTICE, key, params: { unit: phiSiteUnitName(site.key, unit), host, at },
      });
    } catch (error) {
      logRuntimeEvent("error", "notice.core_failed", {
        message: `Core's notice "${PHI_SITE_MEMORY_KILLED_NOTICE}" could not be written.`,
        siteKey: site.key,
        error: normalizeLogThrowable(error),
        meta: { siteId: site.id, topic: PHI_SITE_MEMORY_KILLED_NOTICE, key },
      });
    }
  }
}

/** The decisions for `site-memory-killed`, pure: an open notice without a raise for 24 hours is resolved. */
export function judgePhiSiteMemoryKilled(input: { open: Iterable<PhisStoredNotice>; now: Date }): PhiCoreNoticeCellDecision[] {
  return [...input.open]
    .filter((notice) => input.now.getTime() - Date.parse(notice.lastRaisedAt) >= PHI_SITE_MEMORY_KILLED_QUIET_MS)
    .map((notice) => ({ ...cellKeyOf(notice), resolve: {} }));
}

/** After `upload-sessions.prune`: resolves the `site-memory-killed` notices that stayed quiet. Never throws. */
export async function settlePhiSiteMemoryKilledNotices(now = new Date()) {
  try {
    const open = await readOpenPhiCoreNoticeCells(PHI_SITE_MEMORY_KILLED_NOTICE);
    return await applyPhiCoreNoticeDecisions(PHI_SITE_MEMORY_KILLED_NOTICE, open, judgePhiSiteMemoryKilled({ open: open.values(), now }));
  } catch (error) {
    logRuntimeEvent("error", "notice.core_failed", {
      message: "The notices of processes ended for lack of memory could not be judged.",
      error: normalizeLogThrowable(error),
      meta: { topic: PHI_SITE_MEMORY_KILLED_NOTICE },
    });
    return { raised: 0, resolved: 0 };
  }
}
