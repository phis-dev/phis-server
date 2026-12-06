import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { createPhiPageReference } from "@phis/contracts/references";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  guard: vi.fn(),
  report: vi.fn(),
  sitePage: vi.fn(async () => true),
  subjectOf: vi.fn(),
  list: vi.fn(),
  release: vi.fn(),
  read: vi.fn(),
  schedule: vi.fn(),
  log: vi.fn(),
}));

vi.mock("@/lib/guards/site-admin-api", () => ({ requireSiteBillingApiContext: mocks.guard }));
vi.mock("@/db/entitlements.mts", () => ({
  reportEntitlementDelivery: mocks.report, isSitePageOf: mocks.sitePage, findEntitlementSubjectIdOfUser: mocks.subjectOf,
  listStaffEntitlementsOfSubject: mocks.list,
}));
vi.mock("@/db/products.mts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/products.mts")>()),
  releaseProductDeliverer: mocks.release,
  readProduct: mocks.read,
}));
vi.mock("@/lib/addons/entitlements-capability", () => ({ listPhisEntitlementListeners: () => ["@acme/listener"] }));
vi.mock("@/lib/addons/products-capability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/addons/products-capability")>()),
  listPhisProductListeners: () => ["@acme/seller"],
}));
vi.mock("@/lib/addons/event-trigger", () => ({ schedulePhisAddonEventDelivery: mocks.schedule }));
vi.mock("@/lib/db", () => ({ getPool: () => ({}) }));
vi.mock("@/lib/log", () => ({ logRuntimeEvent: mocks.log }));

import { GET as LIST } from "./route";
import { POST as DELIVERY } from "./[entryId]/delivery/route";
import { POST as RELEASE } from "../products/[id]/deliverer/release/route";

const ID = "@acme/domains:ch";
const page = createPhiPageReference({ kind: "module", ownerModuleId: "@acme/domains", presetKey: "domains" });
const deliver = (body: unknown, entryId = "12") => DELIVERY(
  new NextRequest(`https://site.test/api/site/accounting/entitlements/${entryId}/delivery`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }),
  { params: Promise.resolve({ entryId }) },
);
const release = (id = ID, body?: string) => RELEASE(
  new NextRequest(`https://site.test/api/site/accounting/products/${encodeURIComponent(id)}/deliverer/release`, { method: "POST", body }),
  { params: Promise.resolve({ id }) },
);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.guard.mockResolvedValue({ error: null, context: { site: { id: 31, key: "skeleton" }, session: { userId: 7 } } });
  mocks.report.mockResolvedValue({ id: 12, product: ID, delivery: [{ product: ID, state: "delivered", link: null }] });
});

describe("a delivery reported by staff", () => {
  const target = { kind: "page", reference: page };

  it("reports as staff with the acting person, claiming nothing, and tells the drain", async () => {
    const response = await deliver({ product: ID, state: "delivered", link: { ...target, area: "account", newTab: true }, linkLabel: " Your domains " });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ entitlement: { id: 12, product: ID, delivery: [{ product: ID, state: "delivered", link: null }] } });
    expect(mocks.report).toHaveBeenCalledWith({}, {
      siteId: 31, entryId: 12, product: ID, state: "delivered", link: { page, label: "Your domains" },
      reporter: { kind: "staff", userId: 7 }, listeners: ["@acme/listener"], productListeners: ["@acme/seller"],
    });
    expect(mocks.schedule).toHaveBeenCalledWith(31);
    expect(mocks.log).toHaveBeenCalledWith("info", "site.entitlements.delivery", expect.objectContaining({ userId: 7, targetId: "12" }));
  });

  it("keeps the link where none is named, removes it with null, and ignores a label without a link", async () => {
    await deliver({ product: ID, state: "pending" });
    expect(mocks.report).toHaveBeenLastCalledWith({}, expect.objectContaining({ state: "pending", link: "keep" }));
    await deliver({ product: ID, state: "pending", link: null, linkLabel: "Domains" });
    expect(mocks.report).toHaveBeenLastCalledWith({}, expect.objectContaining({ state: "pending", link: null }));
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("labels a link without words by the product's title, cut to the longest label", async () => {
    mocks.read.mockResolvedValue({ title: "Domain" });
    for (const linkLabel of [undefined, null, "", "   "]) {
      await deliver({ product: ID, state: "delivered", link: target, linkLabel });
      expect(mocks.report).toHaveBeenLastCalledWith({}, expect.objectContaining({ link: { page, label: "Domain" } }));
    }
    expect(mocks.read).toHaveBeenCalledWith({}, 31, ID);
    mocks.read.mockResolvedValue({ title: "x".repeat(120) });
    await deliver({ product: ID, state: "delivered", link: target });
    expect(mocks.report).toHaveBeenLastCalledWith({}, expect.objectContaining({ link: { page, label: `${"x".repeat(79)}\u2026` } }));
    mocks.read.mockResolvedValue(null);
    expect((await deliver({ product: ID, state: "delivered", link: target })).status).toBe(400);
  });

  it("refuses a body it does not take, and answers the entry not found or not holding the product", async () => {
    for (const body of ["no json", [], { product: ID, state: "shipped" }, { product: "domains", state: "pending" }, { product: ID, state: "pending", note: "x" },
      { product: ID, state: "pending", link: { page, label: "Domains" } }, { product: ID, state: "pending", link: { kind: "page", reference: "/account/domains" } },
      { product: ID, state: "pending", link: { kind: "external", href: "https://example.com" } }, { product: ID, state: "pending", link: "/account" },
      { product: ID, state: "pending", link: { ...target, params: { slug: "a" } } }, { product: ID, state: "pending", link: target, linkLabel: 4 },
      { product: ID, state: "pending", link: target, linkLabel: "x".repeat(81) }, { product: ID, state: "pending", link: target, linkLabel: "a\u0007b" }]) {
      expect((await deliver(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await deliver({ product: ID, state: "pending" }, "0")).status).toBe(400);
    expect((await deliver({ product: ID, state: "pending" }, "abc")).status).toBe(400);
    mocks.sitePage.mockResolvedValueOnce(false);
    expect((await deliver({ product: ID, state: "pending", link: { kind: "page", reference: createPhiPageReference({ kind: "site", pageScopeId: 4 }) },
      linkLabel: "Domains" })).status).toBe(400);
    expect(mocks.report).not.toHaveBeenCalled();
    mocks.report.mockResolvedValueOnce(null);
    expect((await deliver({ product: ID, state: "pending" })).status).toBe(404);
    mocks.report.mockResolvedValueOnce("not-part");
    expect((await deliver({ product: ID, state: "pending" })).status).toBe(400);
    expect(mocks.schedule).not.toHaveBeenCalled();
  });

  it("answers the guard's refusal for anybody but Admin and Accountant", async () => {
    mocks.guard.mockResolvedValue({ error: new Response(null, { status: 403 }), context: null });
    expect((await deliver({ product: ID, state: "pending" })).status).toBe(403);
    expect((await release()).status).toBe(403);
    expect((await list("?userId=12")).status).toBe(403);
    expect(mocks.report).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
  });
});

const list = (query: string) => LIST(new NextRequest(`https://site.test/api/site/accounting/entitlements${query}`));

describe("a member's entitlements for staff", () => {
  const entry = (entryId: number) => ({ entryId, product: { id: ID, title: "Domain" }, deliveries: [] });

  it("lists a page of the member's entries and answers a cursor for the next", async () => {
    mocks.subjectOf.mockResolvedValue(88);
    mocks.list.mockResolvedValueOnce({ entries: [entry(40), entry(39)], more: true });
    const first = await (await list("?userId=12&limit=2")).json();
    expect(first.entitlements).toEqual([entry(40), entry(39)]);
    expect(typeof first.cursor).toBe("string");
    expect(mocks.subjectOf).toHaveBeenCalledWith({}, 31, 12);
    expect(mocks.list).toHaveBeenLastCalledWith({}, { siteId: 31, subjectId: 88, before: null, limit: 2 });
    mocks.list.mockResolvedValueOnce({ entries: [entry(12)], more: false });
    expect(await (await list(`?userId=12&cursor=${first.cursor}`)).json()).toEqual({ entitlements: [entry(12)], cursor: null });
    expect(mocks.list).toHaveBeenLastCalledWith({}, { siteId: 31, subjectId: 88, before: 39, limit: 50 });
  });

  it("answers nothing for a person without a subject, and refuses a query it does not take", async () => {
    mocks.subjectOf.mockResolvedValue(null);
    expect(await (await list("?userId=12")).json()).toEqual({ entitlements: [], cursor: null });
    for (const query of ["", "?userId=x", "?userId=0", "?userId=12&limit=0", "?userId=12&limit=101", "?userId=12&cursor=nonsense"]) {
      expect((await list(query)).status, query).toBe(400);
    }
    expect(mocks.list).not.toHaveBeenCalled();
  });
});

describe("a deliverer's claim released by staff", () => {
  const stored = { id: ID, supplier: "@acme/domains", deliverer: null, publisher: null, type: "domain", title: "Domain", summary: "", imageAssetId: null, imageMedia: null,
    iconAssetId: null, iconMedia: null, description: "", galleryMedia: [], sale: "own", referralUrl: null, flags: 8 | 16, parts: [], state: "active", pendingTerms: null,
    attributes: {}, version: 3, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z" };

  it("releases the claim, logs who did and answers the product row with its deliverer", async () => {
    mocks.release.mockResolvedValue("@acme/keys");
    mocks.read.mockResolvedValue(stored);
    const response = await release();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ released: "@acme/keys", product: { id: ID, deliverer: null, version: 3 } });
    expect(mocks.release).toHaveBeenCalledWith({}, { siteId: 31, productId: ID, listeners: ["@acme/seller"] });
    expect(mocks.schedule).toHaveBeenCalledWith(31);
    expect(mocks.log).toHaveBeenCalledWith("info", "site.products.deliverer.release", expect.objectContaining({ userId: 7, targetId: ID, meta: { released: "@acme/keys" } }));
  });

  it("changes nothing where nobody claimed it, and refuses an unknown product, a malformed id or a body", async () => {
    mocks.release.mockResolvedValue(null);
    mocks.read.mockResolvedValue(stored);
    expect(await (await release()).json()).toMatchObject({ released: null });
    expect(mocks.schedule).not.toHaveBeenCalled();
    mocks.release.mockResolvedValue(undefined);
    expect((await release()).status).toBe(404);
    expect((await release("domains")).status).toBe(400);
    expect((await release(ID, "{}")).status).toBe(400);
  });
});
