import type { NextRequest } from "next/server";

import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { answerSiteEntitlementDelivery } from "@/lib/site-entitlement-delivery";

export const dynamic = "force-dynamic";

/**
 * A delivery reported or corrected by staff (Accounting; Admin and Accountant), as `phis entitlement delivery`
 * does: `{ product, state, link?, linkLabel? }` for the entry's own product or a part of its bundle, `state`
 * `pending`, `delivered` or `failed`. `link` is a Page as the `link-target` Form field holds it (`{ kind: "page",
 * reference, ... }`; its Area, fragment and new-tab choice are not kept, route `params`, an external address and a
 * Site path are refused), kept as `{ page: reference, label }`; absent keeps the link the previous report has,
 * `null` removes it. `linkLabel` is the link's words, read only beside a link: absent, `null` or `""` is the
 * product's title (cut to 80 characters). Whatever Add-on claimed the product; it claims nothing, and the report
 * records `@phis/server` and the acting person. Answers `{ entitlement }`, the entry as it now stands; `404` for
 * an entry the Site does not have, `400` for a body it does not take or a product that is neither the entry's nor
 * a part of its bundle.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ entryId: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  return answerSiteEntitlementDelivery(request, context, (await params).entryId);
}
