import "server-only";

import { getPool } from "@/lib/db";
import { resolvePhisMediaStorageConfig } from "@/lib/media-storage";
import type { PhiMediaStoragePolicyProfile } from "@/lib/media-storage-policies-core";

import { readPhiMediaStoragePolicyProfilesWithDb } from "./media-storage-policy-profiles.mts";

/**
 * The Server's read of the Profiles the storage rules are derived from.
 *
 * The grouping and the rule-writing live in `@/lib/media-storage-policies-core`, which the CLI shares and
 * which therefore holds no SQL: it takes these rows as a parameter.
 */
export async function readPhiMediaStoragePolicyProfiles(): Promise<PhiMediaStoragePolicyProfile[]> {
  // Core's key prefix is one installation-wide setting, so it is read once rather than per row.
  return readPhiMediaStoragePolicyProfilesWithDb(getPool(), resolvePhisMediaStorageConfig().storageKeyPrefix);
}
