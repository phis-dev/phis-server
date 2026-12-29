import type { PhiLadderKey } from "@phis/contracts/access";
import type { PhisGroupLevel } from "@phis/contracts/addon";
import type { PHIS_NOTICE_AUDIENCE_ADMINS, PhisAddonNoticeDescriptor } from "@phis/contracts/notices";

import { PHI_CORE_ACCOUNTING_LADDER } from "@/lib/authorization";

/**
 * Core's own notice topics, declared in code as an Add-on declares its own in its manifest (`notices`), and
 * raised with `raisePhiCoreNotice` under `@phis/server/core`. The words are English source texts, translated
 * for each reader like `TEMPLATE_DEFAULTS`; the audience is a level of one of Core's ladders
 * (`PHI_CORE_LADDERS`) or the Site's Admins. Checked by the same reader as an Add-on's topics
 * (`core-topics.test.ts`), so `%n`, parameters and lengths keep the rules an Add-on is held to.
 */
export type PhiCoreNoticeTopicDescriptor = Omit<PhisAddonNoticeDescriptor, "audience"> & {
  audience: { ladder: PhiLadderKey; level: PhisGroupLevel } | typeof PHIS_NOTICE_AUDIENCE_ADMINS;
};

export const PHI_CORE_NOTICE_TOPICS: readonly PhiCoreNoticeTopicDescriptor[] = [
  /*
   * The Site's tax rate sources proposed changes to its rate table (TAXES.md 6.1): to the Managers of
   * `core:accounting`, who confirm tax changes. Raised by every run of the sources after which some wait, with
   * the number waiting; resolved once no proposal waits any more (all confirmed or rejected). Replaces the
   * mail of each run (owner 2026-12-14, PLAN question 7).
   */
  {
    name: "tax-rates-proposed",
    severity: "warning",
    audience: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: "manager" },
    subject: { text: "Tax rate changes wait for confirmation" },
    lines: [
      { text: "The tax rate sources reported rates that differ from the rate table: %1 proposed changes wait.", parameters: ["waiting"] },
      { text: "They wait in Accounting under Taxes. Nothing changes until a person confirms them." },
    ],
    resolved: [{ text: "No proposed tax rate change waits any more." }],
    parameters: [{ name: "waiting", type: "text" }],
  },
  /*
   * An enabled Add-on's events stopped (SERVER_ADDONS.md, Events): the oldest event it is owed on the Site
   * waits for more than its threshold (`resolvePhiAddonEventsStallMinutes`: the operator's per Site and Add-on,
   * else the manifest's `eventDelivery.stallAfterMinutes`, else 30) -- its handler keeps failing, times out, or the
   * Add-on cannot run (not servable, schema not migrated). Events go in order, so nothing after it arrives.
   * Key: the Add-on (`phiAddonNoticeKey`). Judged by `addon-events.deliver` after each drain; resolved once
   * nothing is owed to it any more. To the Admins: an Add-on's runtime is theirs.
   */
  {
    name: "addon-events-stalled",
    severity: "error",
    audience: "admins",
    subject: { text: "Events for %1 are not delivered", parameters: ["addon"] },
    lines: [
      { text: "%1 events wait for %2; the oldest has waited for more than %3 minutes.", parameters: ["waiting", "addon", "minutes"] },
      { text: "An event that fails holds back the later ones about the same payment, person or conversation; the others are delivered. The Add-on's handler fails, or the Add-on cannot run on this Site." },
      { text: "The server log names the error (addon.event.failed). Nothing is lost: once the cause is fixed the events are delivered." },
    ],
    resolved: [{ text: "The events for %1 were delivered.", parameters: ["addon"] }],
    parameters: [{ name: "addon", type: "text" }, { name: "waiting", type: "text" }, { name: "minutes", type: "text" }],
  },
  /*
   * Mails the outbox gave up on (design/NOTIFICATIONS.md section 7): at least
   * `PHI_NOTIFICATIONS_UNDELIVERABLE_MIN` rows of the Site reached the attempt ceiling within the last day.
   * One failed address is a person's mistake and stays in the log; several mean the mail server refuses or
   * cannot be reached. No key. Judged by `notifications.deliver`; resolved once no mail was given up for a day.
   */
  {
    name: "notifications-undeliverable",
    severity: "error",
    audience: "admins",
    subject: { text: "Mails from this Site could not be sent" },
    lines: [
      { text: "%1 mails were given up in the last 24 hours, each after eight attempts.", parameters: ["failed"] },
      { text: "The mail server refused them or could not be reached. The server log names the reason (mail.failed); the server's email settings name the mail server." },
      { text: "A mail that was given up is not sent again." },
    ],
    resolved: [{ text: "No mail was given up in the last 24 hours." }],
    parameters: [{ name: "failed", type: "text" }],
  },
  /*
   * Core's dunning (`billing.dunning`) could not remind of overdue invoices it should have reminded of: no
   * open series numbers reminders, no billing renderer, a reminder the renderer cannot render, a fee's tax
   * not recorded, or an error. Raised by a run that met one on the Site, with the number; resolved by a
   * run that looked at all of the Site's candidates and met none. To the Managers of `core:accounting`, who
   * keep the billing settings.
   */
  {
    name: "billing-dunning-failed",
    severity: "warning",
    audience: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: "manager" },
    subject: { text: "Reminders of overdue invoices could not be issued" },
    lines: [
      { text: "The dunning could not remind of %1 overdue invoices in its last run.", parameters: ["failed"] },
      { text: "A reminder needs an open number series for reminders and a billing renderer (Accounting, Billing settings). The server log names each invoice (billing.dunning.skipped, billing.dunning.failed)." },
      { text: "The dunning tries again with its next daily run." },
    ],
    resolved: [{ text: "The dunning reminded of every overdue invoice again." }],
    parameters: [{ name: "failed", type: "text" }],
  },
  /*
   * A unit of the Site was ended for lack of memory (`memoryKills` of its runtime report), by its own limit,
   * the slice's or the host's: systemd does not tell which. Keys `instance` and `build`; a repeat counts up.
   * Resolved by `upload-sessions.prune` once none was raised for 24 hours. To the Admins.
   */
  {
    name: "site-memory-killed",
    severity: "error",
    audience: "admins",
    subject: { text: "A process of the site ran out of memory" },
    lines: [
      { text: "A process of %1 on %2 was ended for lack of memory at %3.", parameters: ["unit", "host", "at"] },
      { text: "The journal of the unit %1 on that host shows what happened. Check how much memory the site needs and the memory limits of its units, or ask the operator.", parameters: ["unit"] },
    ],
    resolved: [{ text: "No process of the site was ended for lack of memory in the last 24 hours." }],
    parameters: [{ name: "unit", type: "text" }, { name: "host", type: "text" }, { name: "at", type: "text" }],
  },
  /*
   * A Site's media library is close to the operator's limit (`phis site set --media-quota-bytes`): at 90 %
   * of it stored, resolved below 85 % or when the limit is lifted. Judged by `upload-sessions.prune`. To the
   * Admins, who can make room or ask the operator.
   */
  {
    name: "media-site-limit-near",
    severity: "warning",
    audience: "admins",
    subject: { text: "The site's media storage is almost full" },
    lines: [
      { text: "%1 percent of the site's media storage limit of %2 is in use.", parameters: ["percent", "limit"] },
      { text: "Once the limit is reached, no file can be uploaded or imported. Delete files that are no longer needed, or ask the operator to raise the limit." },
    ],
    resolved: [{ text: "The site's media storage has room again." }],
    parameters: [{ name: "percent", type: "text" }, { name: "limit", type: "text" }],
  },
  /*
   * The confirmation codes of `email-proof:v1` in the last 24 hours reach the Site's daily limit: raised at 80 %
   * of it, resolved below 60 %. Once it is reached visitors get no code. No notice for a limit of 0.
   */
  {
    name: "email-proofs-limit-near",
    severity: "warning",
    audience: "admins",
    subject: { text: "Many email confirmation codes were sent" },
    lines: [
      { text: "%1 of at most %2 confirmation codes were sent to visitors in the last 24 hours.", parameters: ["sent", "limit"] },
      { text: "Once the limit is reached, visitors get no code, and for example cannot order without an account. If this is not your usual traffic, somebody may be abusing a form; the server log names the Add-on (email_proof.sent)." },
      { text: "The operator can change the limit (phis site set --email-proofs-per-day)." },
    ],
    resolved: [{ text: "The number of confirmation codes is well below the limit again." }],
    parameters: [{ name: "sent", type: "text" }, { name: "limit", type: "text" }],
  },
  /*
   * Subscriptions whose open period Core could not even try to charge on two days (PAYMENTS.md, dunning): the
   * profile is disabled or its grant withdrawn, or the Provider or the tax engine does not answer. One notice
   * per Site with their number; resolved once none is left. To the Managers of `core:accounting`.
   */
  {
    name: "subscription-charges-unavailable",
    severity: "error",
    audience: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: "manager" },
    subject: { text: "Subscriptions cannot be charged" },
    lines: [
      { text: "%1 subscriptions could not be charged on two or more days, for a reason that is not the customer's.", parameters: ["waiting"] },
      { text: "Check that the payment profile is enabled and granted and that the Provider and the tax engine answer; the server log names each (payment.subscription.postponed)." },
      { text: "A subscription still not charged when its extended grace ends is canceled. One whose payment is unresolved does not end; where the Provider Add-on was removed, a person has to decide." },
    ],
    resolved: [{ text: "Every subscription can be charged again, or has ended." }],
    parameters: [{ name: "waiting", type: "text" }],
  },
  /*
   * A dispute (chargeback) of a payment (PAYMENTS.md, disputes). One notice per payment (key: its id), opened
   * while the dispute waits, closed with its outcome (`won` or `lost`). To the Managers of `core:accounting`.
   */
  {
    name: "payment-disputed",
    severity: "warning",
    audience: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: "manager" },
    subject: { text: "Payment %1 is disputed", parameters: ["reference"] },
    lines: [
      { text: "The payment Provider reports a dispute of the payment %1. Its money may already be off the balance.", parameters: ["reference"] },
      { text: "The settlements of the payment show what moved. A dispute is answered at the Provider." },
    ],
    resolved: [{ text: "The dispute of payment %1 is closed: %2. The sale, its tax and what it granted stay as they are.", parameters: ["reference", "outcome"] }],
    parameters: [{ name: "reference", type: "text" }, { name: "outcome", type: "text" }],
  },
  /*
   * A closed dispute of a payment turned into the other outcome (`lost` -> `won` on appeal, or the reverse).
   * One per payment, opened and closed at once.
   */
  {
    name: "payment-dispute-changed",
    severity: "warning",
    audience: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: "manager" },
    subject: { text: "Dispute of payment %1: the outcome changed", parameters: ["reference"] },
    lines: [
      { text: "The dispute of payment %1 was reported %2 before and is now reported %3.", parameters: ["reference", "previous", "outcome"] },
      { text: "Money moved again: the settlements of the payment show it. Check what the books say about this dispute." },
    ],
    resolved: [{ text: "The dispute of payment %1 now stands as %2. The sale, its tax and what it granted stay as they are.", parameters: ["reference", "outcome"] }],
    parameters: [{ name: "reference", type: "text" }, { name: "previous", type: "text" }, { name: "outcome", type: "text" }],
  },
  /*
   * A refund made at the Provider while a failed refund's tax reversal stood, which Core could not match to it
   * (PAYMENTS.md section 5). One per new refund, opened and closed at once: a person corrects the books.
   */
  {
    name: "payment-refund-unmatched",
    severity: "warning",
    audience: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: "manager" },
    subject: { text: "Check the books: a refund of payment %1", parameters: ["reference"] },
    lines: [
      { text: "The refund %1 over %2 of payment %3 (%4) was made at the payment Provider after a refund of this payment had failed.", parameters: ["refund", "amount", "reference", "payment"] },
      { text: "Failed refunds not made good: %1.", parameters: ["failed"] },
      { text: "The new refund stands on its own, with any tax reversal and credit note of its own. Where it made a failed refund good, the operator says so (phis payment refund settle); the answer names what to correct in the books." },
    ],
    resolved: [{ text: "Reported once for payment %1; PhiS changes nothing by itself.", parameters: ["reference"] }],
    parameters: [{ name: "reference", type: "text" }, { name: "payment", type: "text" }, { name: "refund", type: "text" }, { name: "amount", type: "text" },
      { name: "failed", type: "text" }],
  },
  /*
   * A refund made at the Provider on top of one recorded as paid outside it (PAYMENTS.md section 5): more went
   * back than the payment captured. One per such refund, opened and closed at once: a person checks.
   */
  {
    name: "payment-refund-exceeds",
    severity: "warning",
    audience: { ladder: PHI_CORE_ACCOUNTING_LADDER, level: "manager" },
    subject: { text: "More was paid back than payment %1 captured", parameters: ["reference"] },
    lines: [
      { text: "The refund %1 over %2 was made at the payment provider, although the rest of payment %3 was already recorded as paid back outside it. Check whether the customer was paid twice.", parameters: ["refund", "amount", "payment"] },
    ],
    resolved: [{ text: "Reported once for payment %1; PhiS changes nothing by itself.", parameters: ["reference"] }],
    parameters: [{ name: "reference", type: "text" }, { name: "payment", type: "text" }, { name: "refund", type: "text" }, { name: "amount", type: "text" }],
  },
];
