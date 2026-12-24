import "server-only";

import type { PoolClient } from "pg";
import { readPhisReportedSitePackageNames } from "@/db/site-builds.mts";
import { listSiteModuleMediaAssetReferences, listSiteModuleMediaFolderBranchReferences } from "@/db/site-module-media";
import { getPool } from "@/lib/db";

type ModuleReference = { packageName: string };

/**
 * The references a manual deletion has to respect: those of a package that a release the Site reported holds,
 * running or kept. Without a report nothing is known to be gone, so every reference counts.
 */
async function installedReferences<T extends ModuleReference>(db: Pick<PoolClient, "query">, siteId: number, rows: T[]): Promise<T[]> {
  if (rows.length === 0) return [];
  // Read on every deletion: a new report takes effect without a Core restart or cache expiry.
  const reported = await readPhisReportedSitePackageNames(db, siteId);
  return reported ? rows.filter((row) => reported.has(row.packageName)) : rows;
}

export async function collectInstalledModuleMediaAssetReferences(
  siteId: number,
  assetId: number,
  db: Pick<PoolClient, "query"> = getPool(),
) {
  return installedReferences(db, siteId, await listSiteModuleMediaAssetReferences(db, siteId, assetId));
}

export async function collectInstalledModuleMediaFolderReferences(siteId: number, spaceId: number, folderId: number) {
  const db = getPool();
  return installedReferences(db, siteId, await listSiteModuleMediaFolderBranchReferences(db, siteId, spaceId, folderId));
}
