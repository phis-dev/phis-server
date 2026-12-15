import "server-only";
import { countPhisTaxRateChangesProposed } from "../../db/taxes.mts";
import { getPool } from "../db";
import { logRuntimeEvent, normalizeLogThrowable } from "../log";
import { raisePhiCoreNotice, resolvePhiCoreNotice } from "../notices/raise.ts";
import type { PhisTaxRateSyncResult } from "./rate-sync.ts";

/** Core's notice topic for proposed tax rates (`notices/core-topics.ts`). */
export const PHIS_TAX_RATES_PROPOSED_NOTICE = "tax-rates-proposed";

/**
 * The Accounting notice of a source's proposals (TAXES.md section 3.1): a run of the Site's rate sources that
 * proposed changes raises Core's notice `tax-rates-proposed` to the Managers of `@phis/server/core:accounting`
 * -- who confirm tax changes -- and the Site's Admins where nobody is one, with the number of changes that wait;
 * a later run that proposes more counts a repeat. A run after which nothing waits any more resolves it
 * (owner 2026-12-14, the tax-rate mail becomes a notice). Answers how many changes wait.
 */
export async function noticePhisTaxRatesProposed(siteId: number, result: Pick<PhisTaxRateSyncResult, "proposed">): Promise<number> {
  const waiting = await countPhisTaxRateChangesProposed(getPool(), siteId);
  if (waiting === 0) {
    await resolvePhiCoreNotice({ siteId, topic: PHIS_TAX_RATES_PROPOSED_NOTICE });
  } else if (result.proposed > 0) {
    await raisePhiCoreNotice({ siteId, topic: PHIS_TAX_RATES_PROPOSED_NOTICE, params: { waiting: String(waiting) } });
  }
  return waiting;
}

/**
 * After a person decided a proposal (confirmed or rejected it): the notice is resolved once nothing waits any
 * more, and stays open otherwise. The decision stands whatever happens here; a failure is logged
 * (`tax.rates.notice_failed`) and the next run of the sources settles it.
 */
export async function settlePhisTaxRatesNotice(site: { id: number; key: string }) {
  try {
    if (await countPhisTaxRateChangesProposed(getPool(), site.id) === 0) {
      await resolvePhiCoreNotice({ siteId: site.id, topic: PHIS_TAX_RATES_PROPOSED_NOTICE });
    }
  } catch (error) {
    logRuntimeEvent("error", "tax.rates.notice_failed", { message: "The notice of proposed tax rates could not be settled.", siteKey: site.key, error: normalizeLogThrowable(error) });
  }
}
