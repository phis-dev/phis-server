import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PhisPaymentLineItem } from "@phis/contracts/payments";
import type { PhisTaxCalculateInput, PhisTaxProviderV1 } from "@phis/contracts/taxes";
import type { PhisStoredTaxCalculation, PhisTaxProfile } from "./types.ts";

/** The ledger in memory: what `calculate` reads and writes of its calculations. */
const stored: PhisStoredTaxCalculation[] = [];

vi.mock("../../db/taxes.mts", () => ({
  readPhisTaxProfile: vi.fn(async () => profile),
  readPhisTaxGrant: vi.fn(async () => ({ consumerAddonId: "@test/shop", operations: ["calculate", "record", "reverse", "read"], merchantActions: {}, grantedAt: "" })),
  readPhisTaxSite: vi.fn(async () => ({ timeZone: "Europe/Zurich" })),
}));
vi.mock("../../db/tax-ledger.mts", () => ({
  findReusablePhisTaxCalculation: vi.fn(async (_db: unknown, _scope: unknown, _key: string, _revision: number, fingerprint: string, _seconds: number, reference: string) => {
    const found = stored.filter(entry => entry.fingerprint === fingerprint);
    return found.find(entry => entry.record.reference === reference) ?? found.at(-1) ?? null;
  }),
  insertPhisTaxCalculation: vi.fn(async (_db: unknown, scope: { siteId: number; consumerAddonId: string }, calculation: Omit<PhisStoredTaxCalculation,
    "siteId" | "consumerAddonId" | "createdAt"> & { createdAt?: string }) => {
    stored.push({ ...calculation, siteId: scope.siteId, consumerAddonId: scope.consumerAddonId, createdAt: calculation.createdAt ?? new Date().toISOString() });
  }),
}));

const { PhisTaxEngine } = await import("./engine.ts");
const ledger = await import("../../db/tax-ledger.mts");

const profile: PhisTaxProfile = {
  siteId: 1, key: "service", providerKey: "@test/service/tax", providerAddonId: "@test/service", mode: "test", homeCountry: "CH", credentialReferences: {},
  accountIdentity: "acct_1", revision: 3, enabled: true, retired: false, probedAt: "2026-12-01T00:00:00.000Z",
  features: { bases: ["final", "net"], categories: ["general", "shipping"], businessTaxIds: ["charge"], registrations: [], location: [{ country: "*", requires: [] }],
    calculationSeconds: 7200, maxPartialReversals: 1, flags: 0 },
};

const item = (reference: string, unitMinor: string, quantity = 1): PhisPaymentLineItem =>
  ({ reference, description: reference, quantity, unitMinor, taxCategory: "general", providerTaxCodes: null, product: null, payee: null });
const input = (overrides: Partial<PhisTaxCalculateInput> = {}): PhisTaxCalculateInput => ({
  profileKey: "service", reference: "quote", currency: "CHF", basis: "final", taxDate: "2026-12-06",
  customer: { country: "CH", postalCode: "8000", region: null, addressSource: "billing", taxIds: [], name: "A", line1: "Street 1", line2: null, city: "Zurich" },
  businessTaxIds: "charge", lineItems: [item("print", "5400")], shipping: null, discounts: [], evidence: { ipCountry: "CH" }, ...overrides,
});

const calculate = vi.fn<PhisTaxProviderV1["calculate"]>(async request => ({
  outcome: "calculated", binding: { reference: `calc_${randomUUID()}`, data: {} }, expiresAt: new Date(Date.now() + 3_600_000 * 2).toISOString(),
  lines: request.lines.map(line => ({ reference: line.reference, taxCategory: line.taxCategory, amountMinor: line.amountMinor,
    taxMinor: String(Math.round(Number(line.amountMinor) * 8 / 108)), rate: "8", jurisdiction: "CH", taxability: "taxable" as const })),
}));
const service = { calculate } as unknown as PhisTaxProviderV1;
const engine = () => new PhisTaxEngine({ pool: {} as Pool, scope: { siteId: 1, siteKey: "site", consumerAddonId: "@test/shop" }, signal: new AbortController().signal,
  resolveProvider: async () => service, merchantAuthorized: async () => true });

describe("calculate's reuse", () => {
  beforeEach(() => { stored.length = 0; });

  it("answers the same input under another reference with a copy of its own, without asking the engine", async () => {
    const quote = await engine().calculate(input());
    expect(calculate).toHaveBeenCalledTimes(1);
    const order = await engine().calculate(input({ reference: "order-1" }));
    expect(calculate).toHaveBeenCalledTimes(1);
    expect(order).toEqual({ ...quote, id: order.id, reference: "order-1" });
    expect(order.id).not.toBe(quote.id);
    // The copy keeps the engine's binding, rate rows, check, evidence and hour, with the order's request.
    const [first, copy] = stored;
    expect(copy).toMatchObject({ binding: first!.binding, rateIds: first!.rateIds, taxIdCheckId: first!.taxIdCheckId, evidence: first!.evidence,
      fingerprint: first!.fingerprint, profileRevision: 3, createdAt: first!.createdAt, request: { ...first!.request, reference: "order-1" } });
    // The reference was asked for, so one made under it comes first.
    expect(vi.mocked(ledger.findReusablePhisTaxCalculation).mock.calls.at(-1)![6]).toBe("order-1");
  });

  it("answers the same reference with the same calculation, and other lines with a new one", async () => {
    const quote = await engine().calculate(input());
    expect((await engine().calculate(input())).id).toBe(quote.id);
    expect(stored).toHaveLength(1);
    const more = await engine().calculate(input({ lineItems: [item("print", "5400", 2)] }));
    expect(calculate).toHaveBeenCalledTimes(2);
    expect(more.id).not.toBe(quote.id);
    expect(stored[1]!.fingerprint).not.toBe(stored[0]!.fingerprint);
  });
});

describe("a tax service's seller id and labels", () => {
  beforeEach(() => { stored.length = 0; });

  it("names the seller's tax id it declared for the registration taxed, and the tax as it names it", async () => {
    const declared = profile.features!.registrations;
    profile.features!.registrations = [{ jurisdiction: "CH", kind: "domestic", activeFrom: "2024-01-01", expiresAt: null, taxId: "CHE-123.456.788 MWST" }];
    calculate.mockImplementationOnce(async request => ({
      outcome: "calculated", binding: { reference: `calc_${randomUUID()}`, data: {} }, expiresAt: new Date(Date.now() + 3_600_000 * 2).toISOString(),
      lines: request.lines.map(line => ({ reference: line.reference, taxCategory: line.taxCategory, amountMinor: line.amountMinor,
        taxMinor: "400", rate: "8", jurisdiction: "CH", taxability: "taxable" as const, label: "MWST" })),
    }));
    try {
      const calculation = await engine().calculate(input({ lineItems: [item("print", "5400"), item("ebook", "1000")] }));
      expect(calculation.seller).toEqual({ country: "CH", taxId: "CHE-123.456.788 MWST" });
      expect(calculation.lines.map(line => line.label)).toEqual(["MWST", "MWST"]);
      expect(calculation.additions).toMatchObject([{ kind: "tax", label: "MWST", rate: "8", jurisdiction: "CH" }]);
      // Without a declared id the seller prints none; without a label the tax is called Tax.
      profile.features!.registrations = [];
      const plain = await engine().calculate(input({ lineItems: [item("print", "999")] }));
      expect(plain.seller).toEqual({ country: "CH", taxId: null });
      expect(plain.additions[0]!.label).toBe("Tax");
      expect(plain.lines[0]!.label).toBeUndefined();
    } finally {
      profile.features!.registrations = declared;
    }
  });

  it("refuses a label or a seller id it cannot print", async () => {
    const { validatePhisTaxProviderFeatures, validatePhisTaxProviderLines } = await import("./validation.ts");
    const sent = [{ reference: "print", taxCategory: "general" as const, amountMinor: "5400" }];
    const line = { reference: "print", taxCategory: "general", amountMinor: "5400", taxMinor: "400", rate: "8", jurisdiction: "CH", taxability: "taxable" };
    expect(validatePhisTaxProviderLines([{ ...line, label: null }], sent, "final")[0]).not.toHaveProperty("label");
    for (const label of ["", "x".repeat(41), "two\nlines", 7]) expect(() => validatePhisTaxProviderLines([{ ...line, label }], sent, "final")).toThrow();
    const features = { ...profile.features!, registrations: [{ jurisdiction: "DE", kind: "oss-union", activeFrom: "2024-01-01", expiresAt: null, taxId: "DE123456789" }] };
    expect(validatePhisTaxProviderFeatures(features).registrations[0]).toMatchObject({ taxId: "DE123456789" });
    expect(validatePhisTaxProviderFeatures({ ...features, registrations: [{ ...features.registrations[0], taxId: null }] }).registrations[0]).not.toHaveProperty("taxId");
    for (const taxId of ["", "x".repeat(65), 12]) {
      expect(() => validatePhisTaxProviderFeatures({ ...features, registrations: [{ ...features.registrations[0], taxId }] })).toThrow();
    }
  });
});
