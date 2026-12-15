import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Pool } from "pg";

import type { PhisProductId } from "@phis/contracts/products";
import { createPhiPageReference, type PhiPageReference } from "@phis/contracts/references";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  enablePhiTestAddonForSite,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import {
  EntitlementReplacesMissingError,
  ensureEntitlementSubject,
  findEntitlementSubject,
  grantEntitlement,
  listEntitlements,
  reportEntitlementDelivery,
  type EntitlementDeliveryReporter,
} from "./entitlements.mts";
import { readProduct, registerProduct, releaseProductDeliverer, setProductState } from "./products.mts";
import { normalizePhisProductDraft } from "../lib/addons/product-draft.ts";

const configured = process.env.PHIS_PG_TEST === "1";

const SUPPLIER = "@pgtest/deliver-supplier";
const KEYS = "@pgtest/deliver-keys";
const OTHER_KEYS = "@pgtest/deliver-other-keys";
const SHOP = "@pgtest/deliver-shop";
const LISTENER = "@pgtest/deliver-listener";

/**
 * Who reports a product's delivery (entitlements:v1 `reportDelivery`, D13): its deliverer -- the first Add-on
 * declaring that it delivers that reports for it, recorded on the product -- else its supplier; staff through
 * Core whatever the claim. And `replaces` on `grant` (C03).
 */
describe.skipIf(!configured)("delivery claims and replaced entries", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let subjectId: number;
  let seq = 0;

  async function product() {
    seq += 1;
    const key = `p${seq}`;
    await registerProduct(pool, { siteId: site.id, supplier: SUPPLIER, listeners: [], draft: normalizePhisProductDraft({ key, type: "licence", title: key, summary: "" }) });
    await setProductState(pool, { siteId: site.id, supplier: SUPPLIER, key, state: "active", listeners: [], providers: () => [] });
    return `${SUPPLIER}:${key}` as PhisProductId;
  }
  const grant = async (id: PhisProductId, reference = `order-${(seq += 1)}`, replaces: { product: PhisProductId; reference: string } | null = null) =>
    (await grantEntitlement(pool, { siteId: site.id, subjectId, product: id, source: SHOP, reference, startsAt: null, endsAt: null, quantity: null, counted: false,
      replaces, listeners: [] }))!;
  const report = (entryId: number, id: PhisProductId, reporter: EntitlementDeliveryReporter, state: "pending" | "delivered" | "failed" = "delivered",
    link: { page: PhiPageReference; label: string } | null = null) =>
    reportEntitlementDelivery(pool, { siteId: site.id, entryId, product: id, state, link, reporter, listeners: [LISTENER], productListeners: [LISTENER] });
  const addon = (addonId: string, declaresDelivery = true): EntitlementDeliveryReporter => ({ kind: "addon", addonId, declaresDelivery });
  const productEvents = async (id: string) => (await pool.query(`SELECT 1 FROM phis.addon_event_outbox WHERE site_id = $1 AND event = 'product.changed'
    AND payload->>'productId' = $2`, [site.id, id])).rowCount;
  const reporterOf = async (entryId: number, id: string) => (await pool.query<{ reporter: string; reported_by_user_id: number | null }>(
    `SELECT reporter, reported_by_user_id FROM phis.entitlement_deliveries WHERE entitlement_id = $1 AND product = $2`, [entryId, id])).rows[0];

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("deliverers");
    await enablePhiTestAddonForSite(site, LISTENER);
    subjectId = (await findEntitlementSubject(pool, site.id, await ensureEntitlementSubject(pool, site.id, await createPhiTestUser(site))))!.id;
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("lets the supplier report while nobody claimed, and claims nothing by it", async () => {
    const id = await product();
    const entry = await grant(id);
    expect(await report(entry.id, id, addon(SUPPLIER, true))).toMatchObject({ delivery: [{ product: id, state: "delivered" }] });
    expect((await readProduct(pool, site.id, id))!.deliverer).toBeNull();
    expect(await reporterOf(entry.id, id)).toEqual({ reporter: SUPPLIER, reported_by_user_id: null });
    // An Add-on that neither supplies it nor declares that it delivers is refused.
    expect(await report(entry.id, id, addon(SHOP, false))).toBe("forbidden");
  });

  it("records the first declaring Add-on that reports as the deliverer, and refuses every other, the supplier included", async () => {
    const id = await product();
    const entry = await grant(id);
    const before = (await readProduct(pool, site.id, id))!.version;
    expect(await report(entry.id, id, addon(KEYS), "pending")).toMatchObject({ delivery: [{ product: id, state: "pending" }] });
    const claimed = (await readProduct(pool, site.id, id))!;
    expect(claimed).toMatchObject({ deliverer: KEYS, version: before + 1 });
    expect(await productEvents(id)).toBe(1);
    expect(await reporterOf(entry.id, id)).toEqual({ reporter: KEYS, reported_by_user_id: null });
    // The claim holds for every entry of the product.
    const second = await grant(id);
    expect(await report(second.id, id, addon(KEYS))).toMatchObject({ delivery: [{ state: "delivered" }] });
    expect(await report(entry.id, id, addon(OTHER_KEYS))).toBe("claimed");
    expect(await report(entry.id, id, addon(SUPPLIER, false))).toBe("claimed");
    // A report that is refused writes nothing; the claim stays and nothing more is said of the product.
    expect((await listEntitlements(pool, { siteId: site.id, subjectId, product: id })).find(row => row.id === entry.id)!.delivery).toMatchObject([{ state: "pending" }]);
    expect(await productEvents(id)).toBe(1);
  });

  it("lets staff report and correct whatever the claim, with the person acting, and claim nothing", async () => {
    const id = await product();
    const entry = await grant(id);
    await report(entry.id, id, addon(KEYS));
    const staffUser = await createPhiTestUser(site);
    expect(await report(entry.id, id, { kind: "staff", userId: staffUser }, "failed")).toMatchObject({ delivery: [{ state: "failed" }] });
    expect(await reporterOf(entry.id, id)).toEqual({ reporter: "@phis/server", reported_by_user_id: staffUser });
    expect((await readProduct(pool, site.id, id))!.deliverer).toBe(KEYS);
    // The operator at the shell is nobody's user.
    const link = { page: createPhiPageReference({ kind: "module", ownerModuleId: KEYS, presetKey: "keys" }) as PhiPageReference, label: "Keys" };
    expect(await report(entry.id, id, { kind: "staff", userId: null }, "delivered", link)).toMatchObject({ delivery: [{ state: "delivered", link }] });
    expect(await reporterOf(entry.id, id)).toEqual({ reporter: "@phis/server", reported_by_user_id: null });
  });

  it("is released by staff only: the supplier reports again, and the next declaring Add-on that reports claims it", async () => {
    const id = await product();
    const entry = await grant(id);
    await report(entry.id, id, addon(KEYS));
    expect(await releaseProductDeliverer(pool, { siteId: site.id, productId: id, listeners: [LISTENER] })).toBe(KEYS);
    expect((await readProduct(pool, site.id, id))!.deliverer).toBeNull();
    expect(await productEvents(id)).toBe(2);
    expect(await releaseProductDeliverer(pool, { siteId: site.id, productId: id, listeners: [LISTENER] })).toBeNull();
    expect(await releaseProductDeliverer(pool, { siteId: site.id, productId: `${SUPPLIER}:nothing` as PhisProductId, listeners: [] })).toBeUndefined();
    // The reports made stay; the supplier reports again, and claims nothing.
    expect(await report(entry.id, id, addon(SUPPLIER, false), "failed")).toMatchObject({ delivery: [{ state: "failed" }] });
    expect(await report(entry.id, id, addon(OTHER_KEYS))).toMatchObject({ delivery: [{ state: "delivered" }] });
    expect((await readProduct(pool, site.id, id))!.deliverer).toBe(OTHER_KEYS);
    // A product the Site does not have cannot be claimed.
    expect(await report(entry.id, `${SUPPLIER}:absent` as PhisProductId, addon(KEYS))).toBe("not-part");
  });

  it("records which entry of the same source a grant replaces, never touching the old one, and refuses one the source lacks", async () => {
    const id = await product();
    const larger = await product();
    const old = await grant(id, "order-private");
    const replacing = await grant(larger, "order-premium", { product: id, reference: "order-private" });
    expect(replacing).toMatchObject({ product: larger, reference: "order-premium", replaces: { product: id, reference: "order-private" } });
    expect((await listEntitlements(pool, { siteId: site.id, subjectId, product: id }))[0]).toMatchObject({ id: old.id, replaces: null, standing: "valid", flags: 0 });
    // A repeated grant answers the first entry, whatever it names.
    expect(await grant(larger, "order-premium", { product: larger, reference: "elsewhere" })).toEqual(replacing);
    // Another source's entry of that name is not this source's: refused, as an entry nobody has is.
    await grantEntitlement(pool, { siteId: site.id, subjectId, product: id, source: OTHER_KEYS, reference: "theirs", startsAt: null, endsAt: null, quantity: null,
      counted: false, listeners: [] });
    await expect(grant(larger, "order-3", { product: id, reference: "theirs" })).rejects.toBeInstanceOf(EntitlementReplacesMissingError);
    await expect(grant(larger, "order-4", { product: id, reference: "nobody" })).rejects.toBeInstanceOf(EntitlementReplacesMissingError);
    expect((await listEntitlements(pool, { siteId: site.id, subjectId, product: larger })).map(entry => entry.reference)).toEqual(["order-premium"]);
  });
});
