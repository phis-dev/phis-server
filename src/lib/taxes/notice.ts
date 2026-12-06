import "server-only";
import { PhiBaseRole } from "@phis/contracts/access";
import { listPhiSiteUserIdsWithCoreRoles } from "../../db/user-site-memberships.ts";
import { notifyPhiPerson } from "../notifications/enqueue.ts";
import type { PhisTaxRateSyncResult } from "./rate-sync.ts";

/**
 * The Accounting notice of a source's proposals (TAXES.md section 6.1, owner 2026-12-06, answer 3): once per
 * run of the Site's rate sources that proposed changes, a Core notification to each of the Site's Admins and
 * Accountants, delivered as mail by the notification drain. A run that proposed nothing writes to nobody.
 * Answers how many people were written to.
 */
export async function noticePhisTaxRatesProposed(siteId: number, result: Pick<PhisTaxRateSyncResult, "proposed" | "date">): Promise<number> {
  if (result.proposed === 0) return 0;
  const recipients = await listPhiSiteUserIdsWithCoreRoles(siteId, PhiBaseRole.Admin | PhiBaseRole.Accountant);
  for (const userId of recipients) {
    await notifyPhiPerson({ siteId, occasion: "tax_rates_proposed", recipient: { userId }, params: { proposed: result.proposed, date: result.date }, immediate: false });
  }
  return recipients.length;
}
