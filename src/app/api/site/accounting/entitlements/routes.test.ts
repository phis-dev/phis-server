import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { createPhiPageReference } from "@phis/contracts/references";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  guard: vi.fn(),
  report: vi.fn(),
  sitePage: vi.fn(async () => true),
  release: vi.fn(),
  read: vi.fn(),
  schedule: vi.fn(),
  log: vi.fn(),
}));

vi.mock("@/lib/guards/site-admin-api", () => ({ requireSiteBillingApiContext: mocks.guard }));
vi.mock("@/db/entitlements.mts", () => ({ reportEntitlementDelivery: mocks.report, isSitePageOf: mocks.sitePage }));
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
  it("reports as staff with the acting person, claiming nothing, and tells the drain", async () => {
    const response = await deliver({ product: ID, state: "delivered", link: { page, label: " Your domains " } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ entitlement: { id: 12, product: ID, delivery: [{ product: ID, state: "delivered", link: null }] } });
    expect(mocks.report).toHaveBeenCalledWith({}, {
      siteId: 31, entryId: 12, product: ID, state: "delivered", link: { page, label: "Your domains" },
      reporter: { kind: "staff", userId: 7 }, listeners: ["@acme/listener"], productListeners: ["@acme/seller"],
    });
    expect(mocks.schedule).toHaveBeenCalledWith(31);
    expect(mocks.log).toHaveBeenCalledWith("info", "site.entitlements.delivery", expect.objectContaining({ userId: 7, targetId: "12" }));
    // No link, or null: none kept.
    await deliver({ product: ID, state: "pending", link: null });
    expect(mocks.report).toHaveBeenLastCalledWith({}, expect.objectContaining({ state: "pending", link: null }));
  });

  it("refuses a body it does not take, and answers the entry not found or not holding the product", async () => {
    for (const body of ["no json", [], { product: ID, state: "shipped" }, { product: "domains", state: "pending" }, { product: ID, state: "pending", note: "x" },
      { product: ID, state: "pending", link: { page: "/account/domains", label: "Domains" } }, { product: ID, state: "pending", link: { page, label: "" } },
      { product: ID, state: "pending", link: { page, label: "Domains", extra: 1 } }]) {
      expect((await deliver(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await deliver({ product: ID, state: "pending" }, "0")).status).toBe(400);
    expect((await deliver({ product: ID, state: "pending" }, "abc")).status).toBe(400);
    mocks.sitePage.mockResolvedValueOnce(false);
    expect((await deliver({ product: ID, state: "pending", link: { page: createPhiPageReference({ kind: "site", pageScopeId: 4 }), label: "Domains" } })).status).toBe(400);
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
    expect(mocks.report).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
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
