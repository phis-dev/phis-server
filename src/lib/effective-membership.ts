import "server-only";

import type { PoolClient } from "pg";

import { readAvailablePhisProviderIds } from "@/lib/addons/capability-snapshot";
import { PHI_CORE_GROUP_PROVIDER_ID } from "@/lib/constants/site-groups";

/**
 * Whether one `site_group_members` row (`memberRef`) of its group (`groupRef`) counts, as SQL: the group in
 * service, the row not expired, and both the group's provider and the row's source available on the Site --
 * the rule `projectPhiEffectiveGroupClaims` applies to claims. `providersParam` names a `text[]` of
 * `readPhiMembershipProviderIds`.
 */
export function phiEffectiveMembershipSql(memberRef: string, groupRef: string, providersParam: string) {
  return `${groupRef}.retired_at IS NULL
      AND (${memberRef}.valid_until IS NULL OR ${memberRef}.valid_until > NOW())
      AND ${memberRef}.source_provider_id = ANY(${providersParam}::text[])
      AND ${groupRef}.provider_id = ANY(${providersParam}::text[])`;
}

/** The providers whose groups and memberships count on a Site: the available ones, and Core. */
export async function readPhiMembershipProviderIds(siteId: number, db?: Pick<PoolClient, "query">) {
  return [...new Set([PHI_CORE_GROUP_PROVIDER_ID, ...await readAvailablePhisProviderIds(siteId, db)])];
}
