import type { PhiLadderKey } from "@phis/contracts/access";
import type { PhisGroupLevel } from "@phis/contracts/addon";
import type { PhisAddonNoticeDescriptor } from "@phis/contracts/notices";

import { PHI_CORE_ACCOUNTING_LADDER } from "@/lib/authorization";

/**
 * Core's own notice topics, declared in code as an Add-on declares its own in its manifest (`notices`), and
 * raised with `raisePhiCoreNotice` under `@phis/server/core`. The words are English source texts, translated
 * for each reader like `TEMPLATE_DEFAULTS`; the audience is a level of one of Core's ladders
 * (`PHI_CORE_LADDERS`) or the Site's Admins. Checked by the same reader as an Add-on's topics
 * (`core-topics.test.ts`), so `%n`, parameters and lengths keep the rules an Add-on is held to.
 */
export type PhiCoreNoticeTopicDescriptor = Omit<PhisAddonNoticeDescriptor, "audience"> & {
  audience: { ladder: PhiLadderKey; level: PhisGroupLevel } | { admins: true };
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
];
