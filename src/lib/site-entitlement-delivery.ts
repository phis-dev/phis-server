import "server-only";

import { NextResponse, type NextRequest } from "next/server";

import { PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX, type PhisEntitlementDeliveryLink } from "@phis/contracts/entitlements";
import { readPhiPageReference } from "@phis/contracts/references";

import { isSitePageOf, reportEntitlementDelivery } from "@/db/entitlements.mts";
import { listPhisEntitlementListeners } from "@/lib/addons/entitlements-capability";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import { isPhisProductId } from "@/lib/addons/product-draft";
import { listPhisProductListeners } from "@/lib/addons/products-capability";
import { getPool } from "@/lib/db";
import type { SiteAdminApiGuardedContext } from "@/lib/guards/site-admin-api";
import { isPhiRecord } from "@/lib/helpers/record";
import { logRuntimeEvent } from "@/lib/log";

const refuse = (status: number, error: string) => NextResponse.json({ error }, { status });
const STATES = ["pending", "delivered", "failed"] as const;

/**
 * `POST /api/site/accounting/entitlements/{entryId}/delivery` (D13, phis-contracts 0.11): staff report or correct
 * how far one entry is delivered, through the same write as `entitlements:v1` `reportDelivery`, as staff -- any
 * product whatever Add-on claimed it, claiming nothing, with the acting person recorded
 * (`entitlement_deliveries.reported_by_user_id`). The body is read strictly: `{ product, state, link? }`.
 */
export async function answerSiteEntitlementDelivery(request: NextRequest, context: SiteAdminApiGuardedContext, rawEntryId: string) {
  if (!/^[1-9][0-9]{0,9}$/u.test(rawEntryId) || !Number.isSafeInteger(Number(rawEntryId)) || Number(rawEntryId) > 2_147_483_647) {
    return refuse(400, "The entry id is a positive whole number.");
  }
  const entryId = Number(rawEntryId);
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return refuse(400, "The body is a JSON object.");
  }
  if (!isPhiRecord(body) || Object.keys(body).some((key) => key !== "product" && key !== "state" && key !== "link")) {
    return refuse(400, "The body is { product, state, link? }.");
  }
  if (!isPhisProductId(body.product)) return refuse(400, "product is a product id such as @scope/name:key.");
  const state = body.state;
  if (typeof state !== "string" || !(STATES as readonly string[]).includes(state)) return refuse(400, "state is pending, delivered or failed.");
  let link: PhisEntitlementDeliveryLink | null = null;
  if (body.link !== undefined && body.link !== null) {
    const given = body.link;
    if (!isPhiRecord(given) || Object.keys(given).some((key) => key !== "page" && key !== "label")) return refuse(400, "link is { page, label }.");
    const page = readPhiPageReference(given.page);
    if (!page) return refuse(400, "link.page is a Page reference, never a Site path.");
    const label = typeof given.label === "string" ? given.label.trim() : "";
    if (!label || [...label].length > PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX || /[\u0000-\u001f\u007f]/u.test(label)) {
      return refuse(400, `link.label is 1 to ${PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX} characters without control characters.`);
    }
    if (page.target.kind === "site" && !await isSitePageOf(getPool(), context.site.id, page.target.pageScopeId)) {
      return refuse(400, "link.page is a Page this Site does not have.");
    }
    link = { page: page.reference, label };
  }
  const entry = await reportEntitlementDelivery(getPool(), {
    siteId: context.site.id, entryId, product: body.product, state: state as (typeof STATES)[number], link,
    reporter: { kind: "staff", userId: context.session.userId },
    listeners: listPhisEntitlementListeners(), productListeners: listPhisProductListeners(),
  });
  if (entry === null) return refuse(404, "entitlement_not_found");
  if (entry === "not-part") return refuse(400, "product is neither the entry's product nor a part of its bundle.");
  // Staff are never refused by the claim rule; the answer is typed for Add-ons too.
  if (entry === "forbidden" || entry === "claimed" || entry === "no-product") return refuse(403, "forbidden");
  schedulePhisAddonEventDelivery(context.site.id);
  logRuntimeEvent("info", "site.entitlements.delivery", {
    siteKey: context.site.key,
    userId: context.session.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    targetType: "entitlement",
    targetId: String(entryId),
    meta: { product: body.product, state },
  });
  return NextResponse.json({ entitlement: entry });
}
