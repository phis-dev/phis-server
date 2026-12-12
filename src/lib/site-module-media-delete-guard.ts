import "server-only";

import type { PoolClient } from "pg";
import { listSiteModuleMediaAssetReferences, listSiteModuleMediaFolderBranchReferences } from "@/db/site-module-media";
import { resolvePhiConfigPaths } from "@/lib/config-files";
import { getPool } from "@/lib/db";
import { readSiteModuleDesiredState } from "@/lib/site-module-desired-state.mts";

type ModuleReference = { siteKey: string; packageName: string; key: string };

function installedReferences<T extends ModuleReference>(rows: T[]): T[] {
  if (rows.length === 0) return [];
  // Read on every deletion: module del/rebind takes effect without a Core restart or cache expiry.
  const state = readSiteModuleDesiredState(resolvePhiConfigPaths().root);
  return rows.filter((row) => state.sites[row.siteKey]?.modules.some((entry) => entry.packageName === row.packageName));
}

export async function collectInstalledModuleMediaAssetReferences(
  siteId: number,
  assetId: number,
  db: Pick<PoolClient, "query"> = getPool(),
) {
  return installedReferences(await listSiteModuleMediaAssetReferences(db, siteId, assetId));
}

export async function collectInstalledModuleMediaFolderReferences(siteId: number, spaceId: number, folderId: number) {
  return installedReferences(await listSiteModuleMediaFolderBranchReferences(getPool(), siteId, spaceId, folderId));
}
