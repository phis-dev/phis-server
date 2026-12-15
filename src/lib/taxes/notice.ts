import "server-only";
import { countPhisTaxRateChangesProposed } from "../../db/taxes.mts";
import { logRuntimeEvent, normalizeLogThrowable } from "../log";
import { settlePhiCoreNotice } from "../notices/raise.ts";

/** Core's notice topic for proposed tax rates (`notices/core-topics.ts`). */
export const PHIS_TAX_RATES_PROPOSED_NOTICE = "tax-rates-proposed";

/**
 * The Accounting notice of a source's proposals (TAXES.md section 3.1): after every run of the Site's rate
 * sources Core's notice `tax-rates-proposed` is raised to the Managers of `@phis/server/core:accounting` -- who
 * confirm tax changes -- and the Site's Admins where nobody is one, with the number of changes that wait, as
 * long as any waits: opened, reopened, or counted a repeat (one UPDATE, no mail). A run after which nothing waits
 * resolves it (owner 2026-12-14, the tax-rate mail becomes a notice). The count is read under the notice
 * sender's lock, on the transaction that writes the notice, so a decision settled at the same moment cannot
 * leave it resolved while changes wait or open while none does. Answers how many changes wait.
 */
export async function noticePhisTaxRatesProposed(siteId: number): Promise<number> {
  let waiting = 0;
  await settlePhiCoreNotice({
    siteId,
    topic: PHIS_TAX_RATES_PROPOSED_NOTICE,
    decide: async (db) => {
      waiting = await countPhisTaxRateChangesProposed(db, siteId);
      return waiting === 0 ? { resolve: {} } : { raise: { waiting: String(waiting) } };
    },
  });
  return waiting;
}

/**
 * After a person decided a proposal (confirmed or rejected it): the notice is resolved once nothing waits any
 * more, and stays as it is otherwise -- counted under the same lock as a run's raise. The decision stands
 * whatever happens here; a failure is logged (`tax.rates.notice_failed`) and the next run of the sources
 * settles it.
 */
export async function settlePhisTaxRatesNotice(site: { id: number; key: string }) {
  try {
    await settlePhiCoreNotice({
      siteId: site.id,
      topic: PHIS_TAX_RATES_PROPOSED_NOTICE,
      decide: async (db) => (await countPhisTaxRateChangesProposed(db, site.id) === 0 ? { resolve: {} } : null),
    });
  } catch (error) {
    logRuntimeEvent("error", "tax.rates.notice_failed", { message: "The notice of proposed tax rates could not be settled.", siteKey: site.key, error: normalizeLogThrowable(error) });
  }
}
