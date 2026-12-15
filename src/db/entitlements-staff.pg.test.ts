import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Pool } from "pg";

import type { PhisProductId } from "@phis/contracts/products";
import { createPhiPageReference, type PhiPageReference } from "@phis/contracts/references";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import {
  ensureEntitlementSubject,
  findEntitlementSubject,
  findEntitlementSubjectIdOfUser,
  grantEntitlement,
  listStaffEntitlementsOfSubject,
  reportEntitlementDelivery,
} from "./entitlements.mts";
import { registerProduct, setProductState } from "./products.mts";
import { normalizePhisProductDraft } from "../lib/addons/product-draft.ts";

const configured = process.env.PHIS_PG_TEST === "1";

const SUPPLIER = "@pgtest/staff-entitlements-supplier";
const SHOP = "@pgtest/staff-entitlements-shop";

/**
 * Accounting's list of a member's entries (`GET /api/site/accounting/entitlements`) and staff's delivery report
 * that keeps the link it had when it names none.
 */
describe.skipIf(!configured)("a member's entitlements for staff", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let userId: number;
  let subjectId: number;
  let staffUser: number;
  let seq = 0;

  async function product(title: string, parts: PhisProductId[] = []) {
    seq += 1;
    const key = `p${seq}`;
    await registerProduct(pool, { siteId: site.id, supplier: SUPPLIER, listeners: [],
      draft: normalizePhisProductDraft({ key, type: "licence", title, summary: "", parts }) });
    await setProductState(pool, { siteId: site.id, supplier: SUPPLIER, key, state: "active", listeners: [], providers: () => [] });
    return `${SUPPLIER}:${key}` as PhisProductId;
  }
  const grant = async (id: PhisProductId, endsAt: string | null = null) =>
    (await grantEntitlement(pool, { siteId: site.id, subjectId, product: id, source: SHOP, reference: `order-${(seq += 1)}`, startsAt: null, endsAt,
      quantity: null, counted: false, replaces: null, listeners: [] }))!;
  const page = createPhiPageReference({ kind: "module", ownerModuleId: SUPPLIER, presetKey: "keys" }) as PhiPageReference;
  const report = (entryId: number, id: PhisProductId, state: "pending" | "delivered" | "failed", link: { page: PhiPageReference; label: string } | null | "keep") =>
    reportEntitlementDelivery(pool, { siteId: site.id, entryId, product: id, state, link, reporter: { kind: "staff", userId: staffUser }, listeners: [],
      productListeners: [] });
  const list = (before: number | null, limit: number) => listStaffEntitlementsOfSubject(pool, { siteId: site.id, subjectId, before, limit });

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("staff-entitlements");
    userId = await createPhiTestUser(site);
    subjectId = (await findEntitlementSubject(pool, site.id, await ensureEntitlementSubject(pool, site.id, userId)))!.id;
    staffUser = await createPhiTestUser(site);
    await pool.query(`INSERT INTO phis.user_profiles (user_id, first_name, last_name, display_name) VALUES ($1, 'Grace', 'Hopper', NULL)`, [staffUser]);
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("finds a member's subject without issuing one", async () => {
    expect(await findEntitlementSubjectIdOfUser(pool, site.id, userId)).toBe(subjectId);
    expect(await findEntitlementSubjectIdOfUser(pool, site.id, await createPhiTestUser(site))).toBeNull();
  });

  it("lists entries newest first, a page at a time, with title, until, parts and who reported", async () => {
    const single = await product("Single licence");
    const endsAt = new Date(Date.now() + 86_400_000).toISOString();
    const first = await grant(single, endsAt);
    const partA = await product("Part A");
    const partB = await product("Part B");
    const bundle = await product("The bundle", [partB, partA]);
    const second = await grant(bundle);
    await report(second.id, partA, "delivered", { page, label: "Show key" });

    const whole = await list(null, 10);
    expect(whole.more).toBe(false);
    expect(whole.entries.map(entry => entry.entryId)).toEqual([second.id, first.id]);
    expect(whole.entries[1]).toMatchObject({
      entryId: first.id, product: { id: single, title: "Single licence" }, source: SHOP, standing: "valid", flags: 0, endsAt, until: endsAt,
      subscription: null, quantity: null, replaces: null, deliveries: [{ product: { id: single, title: "Single licence" }, delivery: null }],
    });
    const bundled = whole.entries[0]!;
    expect(bundled).toMatchObject({ product: { id: bundle, title: "The bundle" }, endsAt: null, until: null });
    expect(bundled.deliveries).toEqual([
      { product: { id: bundle, title: "The bundle" }, delivery: null },
      { product: { id: partA, title: "Part A" }, delivery: { state: "delivered", link: { page, label: "Show key" }, reportedAt: expect.any(String),
        reporter: { source: "@phis/server", userId: staffUser, name: "Grace Hopper" } } },
      { product: { id: partB, title: "Part B" }, delivery: null },
    ]);

    const one = await list(null, 1);
    expect(one).toMatchObject({ more: true, entries: [{ entryId: second.id }] });
    const next = await list(second.id, 1);
    expect(next).toMatchObject({ more: false, entries: [{ entryId: first.id }] });
  });

  it("keeps the link a report had when staff name none, and removes it with null", async () => {
    const id = await product("Keys");
    const entry = await grant(id);
    // A first report that keeps has nothing to keep.
    expect(await report(entry.id, id, "pending", "keep")).toMatchObject({ delivery: [{ state: "pending", link: null }] });
    await report(entry.id, id, "pending", { page, label: "Keys" });
    expect(await report(entry.id, id, "delivered", "keep")).toMatchObject({ delivery: [{ state: "delivered", link: { page, label: "Keys" } }] });
    expect(await report(entry.id, id, "delivered", null)).toMatchObject({ delivery: [{ state: "delivered", link: null }] });
  });
});
