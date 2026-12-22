
import { ensureSiteMediaConfig, listAddonMediaSpaces } from "@/db/media-spaces";
import { readSiteMediaStorageSettings } from "@/db/media-storage-settings";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { PhiSiteMediaFlags } from "@/lib/constants/media";
import { createJsonResponse } from "@/lib/api-response";

export const dynamic = "force-dynamic";

/**
 * Internal read of the Site's Media configuration for server-side composition (the Admin Media
 * Settings page loads its Form initial values here). Mutations stay on the session-guarded
 * /api/site/admin/media route; this endpoint is internal-token read-only.
 */
export async function GET(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const config = await ensureSiteMediaConfig(site.id);
  /*
   * The Add-on Spaces this Site holds, reported and not offered.
   *
   * They appear in no Space listing and have no owner, so an administrator would otherwise have no way
   * to learn that a store exists, what it is costing, or which Add-on to name when sizing one. What is
   * in them stays the Add-on's business; what they cost is the Site's.
   */
  const [addonSpaces, storage] = await Promise.all([
    listAddonMediaSpaces(site.id),
    // Where the Spaces write, for the storage form's initial values; written on /api/site/admin/media/storage.
    readSiteMediaStorageSettings(site.id),
  ]);
  return createJsonResponse(request, {
    storage,
    addonSpaces: addonSpaces.map(({ addonId, space }) => ({
      addonId,
      spaceId: space.id,
      usedBytes: space.usedBytes,
      reservedBytes: space.reservedBytes,
      quotaBytes: space.quotaBytes,
    })),
    media: {
      userSpacesEnabled: (config.flags & PhiSiteMediaFlags.UserSpacesEnabled) !== 0,
      groupSpacesEnabled: (config.flags & PhiSiteMediaFlags.GroupSpacesEnabled) !== 0,
      defaultUserQuotaBytes: config.defaultUserQuotaBytes,
      defaultGroupQuotaBytes: config.defaultGroupQuotaBytes,
      defaultAddonQuotaBytes: config.defaultAddonQuotaBytes,
      // The ceilings belong beside the defaults they bound. Without them the page can offer a default
      // it cannot show a limit for, and the limit is the half that refuses.
      maxUserQuotaBytes: config.maxUserQuotaBytes,
      maxGroupQuotaBytes: config.maxGroupQuotaBytes,
      maxAddonQuotaBytes: config.maxAddonQuotaBytes,
      maxObjectBytes: config.maxObjectBytes,
      userSpaceContentKinds: config.userSpaceContentKinds,
      groupSpaceContentKinds: config.groupSpaceContentKinds,
    },
  });
}
