import type { NextRequest } from "next/server";

import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { answerSiteProductDelivererRelease } from "@/lib/site-product-directory";

export const dynamic = "force-dynamic";

/**
 * Releases the claim an Add-on made on a product's delivery (Accounting > Products; Admin and Accountant), as
 * `phis product deliverer release` does: the supplier reports again until the next declaring Add-on that
 * reports claims it. The body is empty. Answers `{ released, product }` -- the Add-on whose claim was released,
 * `null` where nobody had claimed it, and the product in the shape of a `GET /api/site/products` row; `404` for a
 * product the Site does not have. The id is one path segment, percent-encoded (`@`, `/` and `:` are in every id).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  return answerSiteProductDelivererRelease(request, context, (await params).id);
}
