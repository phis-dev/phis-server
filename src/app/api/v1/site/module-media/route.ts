
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { getPool } from "@/lib/db";
import { listSiteModuleMediaFiles, listSiteModuleMediaFolders } from "@/db/site-module-media";
import { createJsonResponse } from "@/lib/api-response";
import type { PhisModuleMediaSiteMapping } from "@phis/contracts/module-media";

export const dynamic = "force-dynamic";

/**
 * Which Asset or Media Folder stands for each name a Module package declares, for the Site's runtime.
 *
 * Ids only (package, key -> id), and only names whose target exists; a name that is gone is absent, which
 * the preset builder reads as `null`. It changes on `phis-site module media sync` and on a rebind, so the Site
 * reads it again after a restart and after a short time. Same access rule as the precedent `@phis/ui` calls
 * the same way, `/api/v1/site/capabilities`: the Site's own key and the Site named by `x-phis-site-key`.
 */
export async function GET(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const [files, folders] = await Promise.all([
    listSiteModuleMediaFiles(getPool(), site.id),
    listSiteModuleMediaFolders(getPool(), site.id),
  ]);
  const mapping: PhisModuleMediaSiteMapping = { assets: {}, folders: {} };
  for (const row of files) {
    if (row.assetId !== null) (mapping.assets[row.packageName] ??= {})[row.key] = row.assetId;
  }
  for (const row of folders) {
    if (row.folderId !== null) (mapping.folders[row.packageName] ??= {})[row.key] = row.folderId;
  }
  return createJsonResponse(request, mapping, { cacheControl: "private, no-store" });
}
