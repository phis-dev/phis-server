import type { NextRequest } from "next/server";

import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { answerSiteEntitlementList } from "@/lib/site-entitlement-delivery";

export const dynamic = "force-dynamic";

/**
 * A member's entitlements in Accounting (Admin and Accountant): `?userId=` (required), `cursor`, `limit` (1 to
 * 100, default 50). Answers `{ entitlements, cursor }`, newest first, every source's and standing, each `{ entryId,
 * product: { id, title }, source, reference, standing, flags, startsAt, endsAt, until, subscription: { id, status,
 * consumerAddonId } | null, quantity, replaces, deliveries, createdAt, updatedAt }` -- `until` when it stops counting
 * (null: no end, or bound with no paid period yet); `deliveries` one per product it delivers (its own, each part of
 * its bundle, any product a report names that is no part any more), each `{ product: { id, title }, delivery: {
 * state, link: { page, label } | null, reportedAt, reporter: { source, userId, name } } | null }`. `cursor` is
 * `null` on the last page; a person without a subject on the Site has none. `400` for a query it does not take.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  return answerSiteEntitlementList(request, context);
}
