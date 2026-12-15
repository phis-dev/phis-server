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
      { text: "Events are delivered in order, so none after the first that fails arrives. The Add-on's handler fails, or the Add-on cannot run on this Site." },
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
];
