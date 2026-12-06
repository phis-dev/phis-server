import "server-only";

import { NextResponse, type NextRequest } from "next/server";

import { PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX, type PhisEntitlementDeliveryLink } from "@phis/contracts/entitlements";
import { readPhiLinkTarget, readPhiPageReference } from "@phis/contracts/references";

import { findEntitlementSubjectIdOfUser, isSitePageOf, listStaffEntitlementsOfSubject, reportEntitlementDelivery } from "@/db/entitlements.mts";
import { readProduct } from "@/db/products.mts";
import { listPhisEntitlementListeners } from "@/lib/addons/entitlements-capability";
import { schedulePhisAddonEventDelivery } from "@/lib/addons/event-trigger";
import { isPhisProductId } from "@/lib/addons/product-draft";
import { listPhisProductListeners } from "@/lib/addons/products-capability";
import { getPool } from "@/lib/db";
import type { SiteAdminApiGuardedContext } from "@/lib/guards/site-admin-api";
import { isPhiRecord } from "@/lib/helpers/record";
import { parseStrictPositiveInt } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";

const refuse = (status: number, error: string) => NextResponse.json({ error }, { status });
const STATES = ["pending", "delivered", "failed"] as const;
const BODY_KEYS = new Set(["product", "state", "link", "linkLabel"]);

/** A label of the Site's own text: at most `PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX` characters, without control characters. */
function isDeliveryLabel(label: string) {
  return [...label].length <= PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX && !/[\u0000-\u001f\u007f]/u.test(label);
}

/** A product's title as a link label: cut to `PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX` characters where it is longer. */
function titleAsLabel(title: string) {
  const characters = [...title.replace(/[\u0000-\u001f\u007f]/gu, " ").trim()];
  return characters.length <= PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX
    ? characters.join("")
    : `${characters.slice(0, PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX - 1).join("").trimEnd()}\u2026`;
}

/**
 * `POST /api/site/accounting/entitlements/{entryId}/delivery` (D13, phis-contracts 0.11): staff report or correct
 * how far one entry is delivered, through the same write as `entitlements:v1` `reportDelivery`, as staff -- any
 * product whatever Add-on claimed it, claiming nothing, with the acting person recorded
 * (`entitlement_deliveries.reported_by_user_id`). The body is read strictly: `{ product, state, link?, linkLabel? }`.
 *
 * `link` is what the `link-target` Form field holds for a Page -- `{ kind: "page", reference, area?, fragment?,
 * newTab? }`, kept as Core's `{ page: reference, label }` (the Area, fragment and new-tab choice are the drawing
 * side's and not kept); a target with route `params`, an external address or a Site path is refused. Absent keeps
 * the link the previous report has, `null` removes it. `linkLabel` is the link's words, read only beside a link:
 * absent, `null` or `""` is the product's title (cut to `PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX` characters).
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
  if (!isPhiRecord(body) || Object.keys(body).some((key) => !BODY_KEYS.has(key))) {
    return refuse(400, "The body is { product, state, link?, linkLabel? }.");
  }
  if (!isPhisProductId(body.product)) return refuse(400, "product is a product id such as @scope/name:key.");
  const state = body.state;
  if (typeof state !== "string" || !(STATES as readonly string[]).includes(state)) return refuse(400, "state is pending, delivered or failed.");
  let link: PhisEntitlementDeliveryLink | null | "keep" = body.link === undefined ? "keep" : null;
  if (body.link !== undefined && body.link !== null) {
    const target = readPhiLinkTarget(body.link);
    if (!target || target.kind !== "page") return refuse(400, "link is a Page as the link-target field holds it: { kind: \"page\", reference }.");
    if (target.params) return refuse(400, "link names a Page without route parameters.");
    const page = readPhiPageReference(target.reference);
    if (!page) return refuse(400, "link.reference is a Page reference, never a Site path.");
    const given = body.linkLabel;
    if (given !== undefined && given !== null && typeof given !== "string") return refuse(400, "linkLabel is a text.");
    let label = typeof given === "string" ? given.trim() : "";
    if (label && !isDeliveryLabel(label)) {
      return refuse(400, `linkLabel is at most ${PHIS_ENTITLEMENT_DELIVERY_LABEL_MAX} characters without control characters.`);
    }
    if (!label) {
      const product = await readProduct(getPool(), context.site.id, body.product);
      label = product ? titleAsLabel(product.title) : "";
      if (!label) return refuse(400, "linkLabel is required for a product the Site does not have.");
    }
    if (page.target.kind === "site" && !await isSitePageOf(getPool(), context.site.id, page.target.pageScopeId)) {
      return refuse(400, "link is a Page this Site does not have.");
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

const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 100;

function encodeListCursor(entryId: number) {
  return Buffer.from(`entry:${entryId}`).toString("base64url");
}

function decodeListCursor(value: string): number | null {
  const match = /^entry:([1-9][0-9]{0,9})$/u.exec(Buffer.from(value, "base64url").toString("utf8"));
  const id = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(id) && id <= 2_147_483_647 ? id : null;
}

/**
 * `GET /api/site/accounting/entitlements?userId=` (Accounting; Admin and Accountant): a member's entries, newest
 * first, a page at a time (`cursor` as the previous page answered it, `limit` 1 to 100, default 50), every
 * source's and standing (`listStaffEntitlementsOfSubject`). Answers `{ entitlements, cursor }`, `cursor` `null`
 * on the last page; a person without a subject on the Site has none. `400` for a `userId`, `cursor` or `limit`
 * it does not take.
 */
export async function answerSiteEntitlementList(request: NextRequest, context: SiteAdminApiGuardedContext) {
  const query = request.nextUrl.searchParams;
  const userId = parseStrictPositiveInt(query.get("userId"));
  if (userId === null || userId > 2_147_483_647) return refuse(400, "userId is a user's id.");
  const rawLimit = query.get("limit");
  const limit = rawLimit === null ? LIST_LIMIT_DEFAULT : parseStrictPositiveInt(rawLimit);
  if (limit === null || limit > LIST_LIMIT_MAX) return refuse(400, `limit is 1 to ${LIST_LIMIT_MAX}.`);
  const rawCursor = query.get("cursor");
  const before = rawCursor ? decodeListCursor(rawCursor) : null;
  if (rawCursor && before === null) return refuse(400, "cursor is the one a listing answered.");
  const subjectId = await findEntitlementSubjectIdOfUser(getPool(), context.site.id, userId);
  if (subjectId === null) return NextResponse.json({ entitlements: [], cursor: null });
  const page = await listStaffEntitlementsOfSubject(getPool(), { siteId: context.site.id, subjectId, before, limit });
  const last = page.entries.at(-1);
  return NextResponse.json({ entitlements: page.entries, cursor: page.more && last ? encodeListCursor(last.entryId) : null });
}
