import "server-only";

import type { PhisAddonJobSchedule } from "@phis/contracts/addon";

import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { drainPhisAddonEventsForSite } from "@/lib/addons/event-delivery";
import { listPhisEntitlementListeners } from "@/lib/addons/entitlements-capability";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import { listPhisAddonEventSiteIds } from "@/db/addon-events";
import { announceEndedEntitlements } from "@/db/entitlements.mts";
import { announcePhisGroupRuleEntitlements, reconcilePhisGroupRuleEntitlements } from "@/db/entitlement-group-rules.mts";
import { readPhisInstalledProviders } from "@/lib/addons/group-rule-providers";
import {
  closePhisSupportTicketsPastRequesterWindow,
  collectOrphanedPhisAddonAssets,
  forgetFinishedPhisGroupInvitations,
  forgetSettledPhisHookDeliveries,
  forgetExpiredPhisUsersAccessLog,
  pruneExpiredPhisAccessRecords,
  forgetSettledPhisQueueRows,
  prunePhisSiteAddresses,
  releaseExpiredPhisUploadSessions,
} from "@/db/maintenance.mts";
import { drainPhiDiscardedMediaObjects } from "@/lib/media-asset-delete";
import { prunePhiJobRuns } from "@/db/job-runs.mts";
import { purgeUnusedPhisSecretInstancesWithDb } from "@/db/server-secret-instances.mts";
import { listPhisSecretInstanceListenersOf } from "@/lib/secrets/instances";
import { deleteExpiredAuthEmailCodes } from "@/db/auth-email-codes";
import { prunePhiEmailProofs } from "@/db/email-proofs";
import { deleteStaleRegistrationIntents } from "@/db/registration-intents";
import { deleteExpiredAuthTransactions } from "@/db/site-auth";
import { deleteExpiredUserSessions } from "@/db/user-sessions";
import { deleteEndedPhiMemberTokensWithDb } from "@/db/user-site-tokens.mts";
import {
  PHI_CORE_JOB_OWNER,
  PHI_JOB_RUN_RETENTION_MS,
  PHI_JOB_RUN_RETENTION_SUB_HOURLY_MS,
} from "@/lib/constants/jobs";
import { getPhisConfigSync } from "@/lib/config";
import { readPhiNoticeResolvedRetentionDays, readPhiRuntimeMetricsRetentionDays } from "@/lib/config-core";
import { prunePhisRuntimeMetricSamples } from "@/db/runtime-metrics.mts";
import { getPool } from "@/lib/db";
import { prunePhisCdnUploads } from "@/lib/cdn-publish.mts";
import { openPhisCdnTarget } from "@/lib/cdn-server";
import { drainPhiNotifications } from "@/lib/notifications/deliver";
import {
  settlePhiAddonEventsStalledNotices,
  settlePhiEmailProofsLimitNotices,
  settlePhiMediaSiteLimitNotices,
  settlePhiNotificationsUndeliverableNotices,
  settlePhiSiteMemoryKilledNotices,
} from "@/lib/notices/core-conditions";
import { remindOpenPhisNotices } from "@/lib/notices/raise";
import { collectDuePhisPaymentRecords, reconcileUnresolvedPhisPayments, runDuePhisPaymentSubscriptions } from "@/lib/payments/runtime";
import { failPhisProviderDocuments, phisProviderDocumentCollector, removeExpiredPhisBillingDocuments, voidIncompletePhisBillingDocuments } from "@/lib/billing/documents";
import { listPhisBillingListeners } from "@/lib/billing/capability";
import { runPhisBillingDunning } from "@/lib/billing/dunning";
import { runDuePhisBillingRenders } from "@/lib/billing/render";
import { prunePhisTaxes, recoverUnresolvedPhisTaxOperations, runDuePhisTaxRateSyncs } from "@/lib/taxes/runtime";

import { isPhiJobStepSubHourly } from "./slots";

/**
 * Core's own jobs: the work this server owes on a clock, scheduled exactly as an Add-on's jobs are.
 *
 * Before the scheduler, each of these was an operator's timer calling the CLI, and an installation
 * without the timer sent no mail twice and delivered no event twice. They run for the stage, not for a
 * Site, because each walks every Site that owes something. The two drains are the retry: the request
 * that wrote a row already tried once, so five minutes is how late a retry is at most.
 *
 * The housekeeping steps (`queues.prune`, `hook-deliveries.prune`, `upload-sessions.prune`, `cdn-uploads.prune`,
 * `addon-assets.collect`, `support-tickets.close`, `payments.recover`) were `phis maintain` tasks that an
 * operator's timer had to call; `users-access-log.prune`, `secret-instances.purge` and `addresses.prune` came later and were born both. They run here now, and `phis maintain` stays as the same steps started by
 * hand: job and task call one function (`src/db/maintenance.mts`, `reconcilePhisPayments`), so neither
 * has a window or a bound of its own. Each is bounded per run and looks at the signal where it loops.
 * `addon-storage` is not among them: it lists every store in full and stays in `phis maintain`.
 */
export type PhiCoreJob = {
  id: string;
  schedule: PhisAddonJobSchedule;
  summary: string;
  run: (signal: AbortSignal) => Promise<void>;
};

/** The (owner, job) pairs whose step is shorter than an hour, whose successful runs are kept a day. */
function listSubHourlyJobs(): { owner: string; jobId: string }[] {
  const pairs: { owner: string; jobId: string }[] = [];
  for (const job of PHI_CORE_JOBS) {
    if (isPhiJobStepSubHourly(job.schedule.every)) pairs.push({ owner: PHI_CORE_JOB_OWNER, jobId: job.id });
  }
  for (const [addonId, entry] of Object.entries(getPhisAddonInstalledManifest())) {
    for (const job of entry.manifest.jobs) {
      if (job.schedule && isPhiJobStepSubHourly(job.schedule.every)) pairs.push({ owner: addonId, jobId: job.id });
    }
  }
  return pairs;
}

export const PHI_CORE_JOBS: readonly PhiCoreJob[] = Object.freeze([
  {
    id: "addon-events.deliver",
    schedule: { every: "5m" },
    summary: "Delivers what the Add-on event outbox still owes, on every Site that owes something, and tells the Admins where an Add-on's events stalled.",
    async run(signal: AbortSignal) {
      for (const siteId of await listPhisAddonEventSiteIds()) {
        if (signal.aborted) return;
        await drainPhisAddonEventsForSite(siteId);
      }
      // What is still owed after the drain: `addon-events-stalled` raised or resolved where that changed.
      if (!signal.aborted) await settlePhiAddonEventsStalledNotices();
    },
  },
  {
    id: "entitlements.expire",
    schedule: { every: "5m" },
    summary: "Announces the entitlements that ended, and those whose grace began, since the last run, once each, to the Add-ons that listen; revokes what group rules gave people who are no longer due it (a membership that ran out or ended with the Site's, a provider no longer available), gives what they are due and lack (joined while the product was not active, a provider available again), and writes the events group rules still owe.",
    async run(signal: AbortSignal) {
      // An ending and a grace's beginning are the changes nobody writes; the outbox rows they owe are delivered like any other.
      const listeners = listPhisEntitlementListeners();
      const sites = new Set(await announceEndedEntitlements(getPool(), listeners));
      // So is a membership that ran out, or went with the person's Site membership, and a provider's availability:
      // what group rules gave and no longer owe is revoked, what they owe and nobody gave is given.
      if (!signal.aborted) await reconcilePhisGroupRuleEntitlements(getPool(), readPhisInstalledProviders);
      // What the write paths could not write themselves (the CLI, a failed attempt, the lapses above), in bounded batches.
      if (!signal.aborted) {
        for (const siteId of await announcePhisGroupRuleEntitlements(getPool(), { listeners, maxBatches: 20 })) sites.add(siteId);
      }
      for (const siteId of sites) schedulePhisAddonEventDelivery(siteId);
    },
  },
  {
    id: "payments.subscriptions.advance",
    schedule: { every: "5m" },
    summary: "Charges the subscription periods that fell due, retries the ones that failed, and ends what was cancelled.",
    async run(signal: AbortSignal) {
      /*
       * Bounded per run, and run again in five minutes: a long list is worked off over several runs
       * instead of holding one for as long as every Provider takes to answer.
       */
      await runDuePhisPaymentSubscriptions(100, signal);
    },
  },
  {
    id: "payments.records.collect",
    schedule: { every: "5m" },
    summary: "Collects what Providers documented and settled for captured payments and refunds, retrying what is not there yet for 14 days, and voids issued documents whose file did not follow within 24 hours.",
    async run(signal: AbortSignal) {
      // Bounded per run (PHIS_PAYMENT_RECORDS_BATCH); what is left is offered again in five minutes.
      await collectDuePhisPaymentRecords(signal, {
        collectDocuments: phisProviderDocumentCollector(listPhisBillingListeners),
        gaveUp: async (task) => { if (task.kind === "documents") await failPhisProviderDocuments(task.siteId, task.paymentId, task.refundId, listPhisBillingListeners); },
      });
      if (signal.aborted) return;
      // What a void owes is delivered by `addon-events.deliver`, like every outbox row.
      await voidIncompletePhisBillingDocuments(listPhisBillingListeners);
    },
  },
  {
    id: "billing.documents.render",
    schedule: { every: "5m" },
    summary: "Renders the billing documents issued for Core to render through the Site's billing renderer, asking again what failed (5 and 15 minutes, an hour, six hours, then daily).",
    async run(signal: AbortSignal) {
      // Bounded per run (PHIS_BILLING_RENDER_BATCH); what is left is offered again in five minutes.
      await runDuePhisBillingRenders(signal);
    },
  },
  {
    id: "billing.documents.retain",
    schedule: { every: "daily", at: "03:25" },
    summary: "Removes the billing documents whose ten years of retention have ended, file first.",
    async run() {
      // Bounded per run; a Site with more is worked off over the following days.
      await removeExpiredPhisBillingDocuments(500);
    },
  },
  {
    id: "billing.dunning",
    schedule: { every: "daily", at: "05:20" },
    summary: "Reminds of every open invoice past its due date, level by level as each Site's billing settings say, and marks the ones whose last level passed.",
    async run(signal: AbortSignal) {
      // Bounded per run; each invoice in its own transaction, a level issued once (its idempotency key).
      const result = await runPhisBillingDunning({ signal });
      // The reminders just issued are rendered now rather than with the next render run; what fails is asked again by it.
      if (result.reminded > 0 && !signal.aborted) await runDuePhisBillingRenders(signal);
    },
  },
  {
    id: "notifications.deliver",
    schedule: { every: "5m" },
    summary: "Mails open notices again once a day, sends what the notification outbox still owes, and tells the Admins where a Site's mails are given up or its confirmation codes are close to their daily limit.",
    async run() {
      await remindOpenPhisNotices();
      await drainPhiNotifications(500);
      await settlePhiNotificationsUndeliverableNotices();
      await settlePhiEmailProofsLimitNotices();
    },
  },
  {
    id: "auth.prune",
    schedule: { every: "hourly" },
    summary: "Drops expired sessions and email codes, ended member tokens, finished sign-in transactions, registrations whose link ran out a week ago, and email proofs older than a day.",
    async run() {
      /*
       * This used to run inside every sign-in and every provider start, a housekeeping delete on the
       * request path of the person signing in. It is the clock's work.
       */
      await deleteExpiredUserSessions();
      await deleteEndedPhiMemberTokensWithDb(getPool());
      await deleteExpiredAuthTransactions();
      await deleteExpiredAuthEmailCodes();
      await deleteStaleRegistrationIntents();
      await prunePhiEmailProofs();
    },
  },
  {
    id: "payments.recover",
    schedule: { every: "hourly" },
    summary: "Asks the Provider for the state of the payments with an unresolved operation, without replaying a command.",
    async run(signal: AbortSignal) {
      // At most PHIS_PAYMENT_RECOVERY_LIMIT payments a run; what is left is offered again next hour.
      await reconcileUnresolvedPhisPayments(signal);
    },
  },
  {
    id: "taxes.operations.recover",
    schedule: { every: "hourly" },
    summary: "Asks tax services to settle the tax recordings and reversals whose outcome is not known, without recording twice.",
    async run(signal: AbortSignal) {
      // At most PHIS_TAX_RECOVERY_LIMIT operations a run; what is left is offered again next hour.
      await recoverUnresolvedPhisTaxOperations(signal);
    },
  },
  {
    id: "upload-sessions.prune",
    schedule: { every: "hourly" },
    summary: "Releases the reservations of upload sessions that ran out and judges the Sites' media limits and memory kill notices.",
    async run(signal: AbortSignal) {
      await releaseExpiredPhisUploadSessions(getPool(), { signal });
      if (!signal.aborted) await settlePhiMediaSiteLimitNotices();
      if (!signal.aborted) await settlePhiSiteMemoryKilledNotices();
    },
  },
  {
    id: "cdn-uploads.prune",
    schedule: { every: "hourly" },
    summary: "Aborts CDN uploads that ran out, finishes the ones whose hashing stalled, and forgets ended ones after 30 days.",
    async run(signal: AbortSignal) {
      // The same run as `phis maintain --task cdn-uploads`; each Site's storage opened through the registry.
      await prunePhisCdnUploads(getPool(), { signal, openTarget: (siteId) => openPhisCdnTarget(siteId) });
    },
  },
  {
    id: "queues.prune",
    schedule: { every: "daily", at: "02:10" },
    summary: "Forgets sent mails, processed payment receipts, delivered Add-on events, CDN grants and resolved notices past their window.",
    async run(signal: AbortSignal) {
      await forgetSettledPhisQueueRows(getPool(), {
        signal, resolvedNoticeRetentionDays: readPhiNoticeResolvedRetentionDays(getPhisConfigSync()),
      });
    },
  },
  {
    id: "hook-deliveries.prune",
    schedule: { every: "daily", at: "02:25" },
    summary: "Forgets webhook deliveries nobody will retry.",
    async run(signal: AbortSignal) {
      await forgetSettledPhisHookDeliveries(getPool(), { signal });
    },
  },
  {
    id: "addon-assets.collect",
    schedule: { every: "daily", at: "02:40" },
    summary: "Collects the files of an Add-on that nothing links to any more.",
    async run(signal: AbortSignal) {
      await collectOrphanedPhisAddonAssets(getPool(), { signal, drain: drainPhiDiscardedMediaObjects });
    },
  },
  {
    id: "support-tickets.close",
    schedule: { every: "daily", at: "02:55" },
    summary: "Writes down as closed the resolved tickets whose requester did not answer within the window.",
    async run() {
      // At most 500 tickets a run, oldest resolution first.
      await closePhisSupportTicketsPastRequesterWindow(getPool());
    },
  },
  {
    id: "addresses.prune",
    schedule: { every: "daily", at: "03:35" },
    summary: "Deletes the removed addresses and the guests' addresses older than 30 days that no retained billing document and no Add-on share names.",
    async run() {
      // At most 1000 addresses a run; the rest is the next day's.
      await prunePhisSiteAddresses(getPool());
    },
  },
  {
    id: "access-records.prune",
    schedule: { every: "hourly" },
    summary: "Forgets access records and their batch ids past each Site's retention (7 days unless the Site's admin set another, 30 at most), and visitor salts older than yesterday.",
    async run(signal: AbortSignal) {
      await pruneExpiredPhisAccessRecords(getPool(), { signal });
    },
  },
  {
    id: "users-access-log.prune",
    schedule: { every: "daily", at: "03:10" },
    summary: "Forgets the users:v1 access log entries past each Site's retention.",
    async run(signal: AbortSignal) {
      await forgetExpiredPhisUsersAccessLog(getPool(), { signal });
    },
  },
  {
    id: "runtime-metrics.prune",
    schedule: { every: "daily", at: "03:20" },
    summary: "Forgets runtime measurements older than the stage's retention (runtimeMetrics.retentionDays, 30 days unless set).",
    async run(signal: AbortSignal) {
      await prunePhisRuntimeMetricSamples(getPool(), {
        days: readPhiRuntimeMetricsRetentionDays(getPhisConfigSync()),
        signal,
      });
    },
  },
  {
    id: "taxes.prune",
    schedule: { every: "daily", at: "03:40" },
    summary: "Forgets tax calculations that expired unrecorded and tax id checks no calculation or transaction refers to.",
    async run(signal: AbortSignal) {
      await prunePhisTaxes(signal);
    },
  },
  {
    id: "taxes.rates.sync",
    schedule: { every: "daily", at: "04:10" },
    summary: "Asks each Site's tax rate sources, in the administrator's order, when its schedule falls due, and writes what differs as proposals a person confirms.",
    async run(signal: AbortSignal) {
      // Each Site's own schedule (weekly unless set) decides whether this run asks it; nothing of a table changes here.
      await runDuePhisTaxRateSyncs(signal);
    },
  },
  {
    id: "secret-instances.purge",
    schedule: { every: "daily", at: "03:50" },
    summary: "Purges the secret instances nobody bound and nothing read within 7 days of their creation (an abandoned credential form), audited.",
    async run(signal: AbortSignal) {
      // The same run as `phis maintain --task secret-instances`; bounded, SKIP LOCKED, safe on two instances.
      const { siteIds } = await purgeUnusedPhisSecretInstancesWithDb(getPool(), {
        signal,
        listeners: listPhisSecretInstanceListenersOf(getPhisAddonInstalledManifest()),
      });
      for (const siteId of siteIds) schedulePhisAddonEventDelivery(siteId);
    },
  },
  {
    id: "group-invitations.prune",
    schedule: { every: "daily", at: "04:25" },
    summary: "Deletes accepted, declined, revoked and expired group invitations 30 days after they ended.",
    async run(signal: AbortSignal) {
      await forgetFinishedPhisGroupInvitations(getPool(), { signal });
    },
  },
  {
    id: "job-runs.prune",
    schedule: { every: "daily", at: "03:30" },
    summary: "Drops finished job runs past their retention; the state rows keep each job's last outcome.",
    async run() {
      await prunePhiJobRuns(getPool(), {
        subHourlyOwnerJobs: listSubHourlyJobs(),
        subHourlyMs: PHI_JOB_RUN_RETENTION_SUB_HOURLY_MS,
        allMs: PHI_JOB_RUN_RETENTION_MS,
      });
    },
  },
]);

export function findPhiCoreJob(jobId: string): PhiCoreJob | null {
  return PHI_CORE_JOBS.find((job) => job.id === jobId) ?? null;
}
