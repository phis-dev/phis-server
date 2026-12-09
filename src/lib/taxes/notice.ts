import "server-only";
import { PhiBaseRole } from "@phis/contracts/access";
import { PhiGroupMembershipFlags } from "@phis/contracts/site-groups";
import { listPhiSiteUserIdsWithCoreRolesOrLadderLevel } from "../../db/user-site-memberships.ts";
import { PHI_CORE_ACCOUNTING_LADDER } from "../authorization.ts";
import { notifyPhiPerson } from "../notifications/enqueue.ts";
import type { PhisTaxRateSyncResult } from "./rate-sync.ts";

/**
 * The Accounting notice of a source's proposals (TAXES.md section 3.1, owner 2026-12-06, answer 3): once per
 * run of the Site's rate sources that proposed changes, a Core notification to each of the Site's Admins and
 * each Manager on Core's ladder `@phis/server/core:accounting` -- who confirms tax changes -- delivered as mail
 * by the notification drain; an Accountant below Manager is not written to (owner, 2026-12-09). A run that
 * proposed nothing writes to nobody. Answers how many people were written to.
 */
export async function noticePhisTaxRatesProposed(siteId: number, result: Pick<PhisTaxRateSyncResult, "proposed" | "date">): Promise<number> {
  if (result.proposed === 0) return 0;
  const recipients = await listPhiSiteUserIdsWithCoreRolesOrLadderLevel(siteId, {
    roleFlags: PhiBaseRole.Admin, ladder: PHI_CORE_ACCOUNTING_LADDER, minLevel: PhiGroupMembershipFlags.Manager,
  });
  for (const userId of recipients) {
    await notifyPhiPerson({ siteId, occasion: "tax_rates_proposed", recipient: { userId }, params: { proposed: result.proposed, date: result.date }, immediate: false });
  }
  return recipients.length;
}
