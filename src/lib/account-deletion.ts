import "server-only";

import { deletePhisAccount } from "@/db/account-deletion.mts";
import { getSiteIdentityById } from "@/db/sites";
import { listPhisUserRemovedListeners, schedulePhisUserEventDelivery } from "@/lib/addons/user-events";
import { listPhisBillingListeners } from "@/lib/billing/capability";
import { getPool } from "@/lib/db";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { drainPhiDiscardedMediaObjects } from "@/lib/media-asset-delete";

export { PhisAccountDeletionRefused } from "@/db/account-deletion.mts";

/**
 * Removes a person from a Site, or deletes their account where `siteId` is null or the Site is the only
 * one it belongs to (`deletePhisAccount`), then does what waits for the commit: the delivery of the events
 * it wrote is scheduled, and the private files it wrote down are removed from storage. A store that
 * refuses keeps its note, and the next deletion on the Site tries again. Answers null where the person is
 * no member of the Site named.
 */
export async function removePhisPerson(input: { userId: number; siteId: number | null }) {
  const result = await deletePhisAccount(getPool(), {
    userId: input.userId,
    siteId: input.siteId,
    userRemovedListeners: listPhisUserRemovedListeners(),
    billingListeners: listPhisBillingListeners(),
  });
  if (!result) {
    return null;
  }
  schedulePhisUserEventDelivery(result.eventSiteIds);
  for (const siteId of new Set(result.objects.map((object) => object.siteId))) {
    try {
      const site = await getSiteIdentityById(siteId);
      await drainPhiDiscardedMediaObjects({
        siteId,
        siteKey: site?.key ?? null,
        objects: result.objects.filter((object) => object.siteId === siteId),
        includePending: false,
      });
    } catch (error) {
      // The notes stay; the objects go with the next deletion on the Site.
      logRuntimeEvent("warn", "account.delete.storage_deferred", {
        message: "Removing a deleted person's files from storage failed; their notes stay for the retry.",
        error: normalizeLogThrowable(error),
        meta: { siteId, userId: input.userId },
      });
    }
  }
  return result;
}
