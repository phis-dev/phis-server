import { describe, expect, it, vi } from "vitest";
import type { PhisAddonManifestV1 } from "@phis/contracts/addon";
import { buildPhisPaymentProviderContext } from "./provider.ts";
import { normalizePhisPaymentTotals, phisPaymentMethodSupports, phisPaymentPricingSelector, phisPaymentReachTakes, phisPaymentReturnUrl, validatePhisPaymentCustomerDetails,
  validatePhisPaymentCustomerEmail, validatePhisPaymentAppearance, validatePhisPaymentMoney, validatePhisPaymentPricing, validatePhisPaymentExpiresAt, validatePhisPaymentRecordedRefund, validatePhisPaymentProfileDraft, validatePhisPaymentProviderProbe, validatePhisPaymentObservation } from "./validation.ts";
import type { PhisPaymentProfile } from "./types.ts";
import { TEST_ALL_METHOD_FLAGS, TEST_CURRENCY_FEATURES, TEST_OPEN_REACH } from "../../../test/payment-features.ts";

describe("Payment authority inputs", () => {
  it("keeps currency exponents independent of display rounding", () => {
    expect(validatePhisPaymentMoney({ currency: "CHF", minor: "1990" })).toBe(2);
    expect(validatePhisPaymentMoney({ currency: "EUR", minor: "1990" })).toBe(2);
    expect(validatePhisPaymentMoney({ currency: "JPY", minor: "1990" })).toBe(0);
    expect(validatePhisPaymentMoney({ currency: "MGA", minor: "1990" })).toBe(2);
    expect(validatePhisPaymentMoney({ currency: "KWD", minor: "1990" })).toBe(3);
    for (const currency of ["chf", "ZZZ", "XXX"]) expect(() => validatePhisPaymentMoney({ currency, minor: "1" })).toThrow();
    for (const minor of ["0", "01", "1.2", "-1", "1e2", "10000000000000000"]) expect(() => validatePhisPaymentMoney({ currency: "CHF", minor })).toThrow();
  });
  it("copies only public method facts out of a Provider probe", () => {
    const pricing = { bases: ["final"] as const, tax: ["none"] as const, maxDiscounts: 0, promotionCodes: "none" as const, flags: 0, merchantOfRecord: null, extra: "private-provider-data" };
    const features = { captureModes: ["automatic"] as const, checkoutKinds: ["redirect"] as const, flags: 14, pricing, currency: TEST_CURRENCY_FEATURES, reach: TEST_OPEN_REACH,
      extra: "private-provider-data" };
    const probe = { merchantIdentity: "acct_test", mode: "test" as const, methods: [{ methodKey: "card", title: "Card", features, extra: "private-provider-data" }] };
    const normalized = validatePhisPaymentProviderProbe(probe, { merchantIdentity: "acct_test", mode: "test" });
    expect(JSON.stringify(normalized)).not.toContain("private-provider-data");
    expect(() => validatePhisPaymentProviderProbe({ ...probe, methods: [...probe.methods, ...probe.methods] }, { merchantIdentity: "acct_test", mode: "test" })).toThrow();
    // Every Provider supports the fixed-total policy; a probe that withholds it is refused.
    const withheld = { ...probe, methods: [{ ...probe.methods[0]!, features: { ...features, pricing: { ...pricing, bases: ["net"] } } }] };
    expect(() => validatePhisPaymentProviderProbe(withheld as unknown as typeof probe, { merchantIdentity: "acct_test", mode: "test" })).toThrow();
  });
  it("takes the 0.9 declarations as flags and refuses a boolean or an unknown bit", () => {
    const pricing = { bases: ["final"] as const, tax: ["none"] as const, maxDiscounts: 0, promotionCodes: "none" as const, flags: 0, merchantOfRecord: null };
    const stored = { setup: ["with-payment"], chargeResult: "notified", flags: 1, perPayer: "many", pricing };
    const base = { captureModes: ["automatic"] as const, checkoutKinds: ["redirect"] as const, flags: TEST_ALL_METHOD_FLAGS, pricing, currency: TEST_CURRENCY_FEATURES, reach: TEST_OPEN_REACH };
    const probe = (features: unknown) => validatePhisPaymentProviderProbe({ merchantIdentity: "acct_test", mode: "test", methods: [{ methodKey: "card", title: "Card", features }] } as never,
      { merchantIdentity: "acct_test", mode: "test" }).methods[0]!.features;
    const every = { units: ["month", "year"], maxDays: null };
    const read = probe({ ...base, stored, collection: { automatic: every, paymentRequest: { units: ["year"], maxDays: 366 }, providerManaged: null },
      documents: { kinds: [{ kind: "invoice", flags: 3 }], issuer: { kind: "provider", name: "Sold through Link, LLC", taxId: "CHE-1" } } });
    expect(read.flags).toBe(TEST_ALL_METHOD_FLAGS);
    expect(read.stored!.flags).toBe(1);
    expect(read.collection).toEqual({ automatic: every, paymentRequest: { units: ["year"], maxDays: 366 }, providerManaged: null });
    expect(read.documents!.issuer.name).toBe("Sold through Link, LLC");
    expect(probe(base).collection).toBeNull();
    // Every pricing bit is known: collects the details, collects tax ids, takes the stated customer, splits among payees.
    expect(probe({ ...base, pricing: { ...pricing, flags: 15 } }).pricing.flags).toBe(15);
    for (const bad of [
      { ...base, flags: 16 },
      { ...base, flags: 8 },                                          // a partial refund without a refund
      { ...base, canRefund: true, flags: undefined },
      { ...base, currency: undefined },
      { ...base, currency: { ...TEST_CURRENCY_FEATURES, conversionCurrencies: ["EUR"] } }, // a conversion currency without a conversion
      { ...base, currency: { ...TEST_CURRENCY_FEATURES, flags: 2 } },
      { ...base, pricing: { ...pricing, flags: 16 } },
      { ...base, reach: undefined },
      { ...base, stored: { ...stored, flags: true } },
      { ...base, collection: { automatic: every, paymentRequest: null, providerManaged: null } }, // automatic without stored
      { ...base, stored, collection: { automatic: { units: [], maxDays: null }, paymentRequest: null, providerManaged: null } },
      { ...base, documents: { kinds: [{ kind: "invoice", flags: 4 }], issuer: { kind: "merchant", name: null, taxId: null } } },
      { ...base, documents: { kinds: [], issuer: { kind: "provider", name: null, taxId: null } } },
    ]) expect(() => probe(bad)).toThrow();
  });
  it("takes the ends a method's checkout can be given, and a consumer's end as an instant", () => {
    const pricing = { bases: ["final"] as const, tax: ["none"] as const, maxDiscounts: 0, promotionCodes: "none" as const, flags: 0, merchantOfRecord: null };
    const features = { captureModes: ["automatic"] as const, checkoutKinds: ["redirect"] as const, flags: 14, pricing, currency: TEST_CURRENCY_FEATURES, reach: TEST_OPEN_REACH };
    const probe = (checkoutExpiry: unknown) => validatePhisPaymentProviderProbe({ merchantIdentity: "acct_test", mode: "test", methods: [{ methodKey: "card", title: "Card", features: { ...features, checkoutExpiry } }] } as never,
      { merchantIdentity: "acct_test", mode: "test" }).methods[0]!.features.checkoutExpiry;
    expect(probe({ minSeconds: 1800, maxSeconds: 86_400, extra: 1 })).toEqual({ minSeconds: 1800, maxSeconds: 86_400 });
    expect(probe(undefined)).toBeNull();
    expect(probe(null)).toBeNull();
    for (const bounds of [{ minSeconds: 0, maxSeconds: 60 }, { minSeconds: 120, maxSeconds: 60 }, { minSeconds: 60, maxSeconds: 32 * 86_400 }, { minSeconds: 1.5, maxSeconds: 60 }, { minSeconds: 60 }]) {
      expect(() => probe(bounds)).toThrow();
    }
    expect(validatePhisPaymentExpiresAt(undefined)).toBeNull();
    expect(validatePhisPaymentExpiresAt("2026-11-22T10:00:00+01:00")).toBe("2026-11-22T09:00:00.000Z");
    for (const value of ["2026-11-22", "2026-11-22T10:00", "2026-11-22T10:00:00", "2026-13-40T10:00:00Z", "tomorrow", 1_800_000_000]) {
      expect(() => validatePhisPaymentExpiresAt(value)).toThrow();
    }
  });
  it("takes a Merchant of Record's reach exactly when the method sells as one", () => {
    const pricing = { bases: ["final", "net"] as const, tax: ["none", "merchant-of-record"] as const, maxDiscounts: 0, promotionCodes: "none" as const, flags: 1,
      merchantOfRecord: { countries: ["CH", "DE", "US"], taxCategories: ["digital-goods", "digital-service"] as const, businessTaxIds: ["charge"] as const } };
    const features = { captureModes: ["automatic"] as const, checkoutKinds: ["redirect"] as const, flags: 14, pricing, currency: TEST_CURRENCY_FEATURES, reach: TEST_OPEN_REACH };
    const probe = (value: unknown) => validatePhisPaymentProviderProbe({ merchantIdentity: "acct_test", mode: "test", methods: [{ methodKey: "card", title: "Card", features: { ...features, pricing: value } }] } as never, { merchantIdentity: "acct_test", mode: "test" });
    expect(probe(pricing).methods[0]!.features.pricing.merchantOfRecord).toEqual(pricing.merchantOfRecord);
    // Stated under merchant-of-record, and only there.
    expect(() => probe({ ...pricing, merchantOfRecord: null })).toThrow();
    expect(() => probe({ ...pricing, tax: ["none"] })).toThrow();
    expect(probe({ ...pricing, tax: ["none"], merchantOfRecord: null }).methods[0]!.features.pricing.merchantOfRecord).toBeNull();
    for (const reach of [
      { ...pricing.merchantOfRecord, countries: [] },
      { ...pricing.merchantOfRecord, countries: ["ch"] },
      { ...pricing.merchantOfRecord, countries: ["CH", "CH"] },
      { ...pricing.merchantOfRecord, taxCategories: ["luxury"] },
      { ...pricing.merchantOfRecord, businessTaxIds: [] },
      { ...pricing.merchantOfRecord, businessTaxIds: ["exempt"] },
    ]) expect(() => probe({ ...pricing, merchantOfRecord: reach })).toThrow();
  });
  it("takes a method's reach: countries once each or no limit, bounds in order", () => {
    const pricing = { bases: ["final"] as const, tax: ["none"] as const, maxDiscounts: 0, promotionCodes: "none" as const, flags: 0, merchantOfRecord: null };
    const features = { captureModes: ["automatic"] as const, checkoutKinds: ["redirect"] as const, flags: 14, pricing, currency: TEST_CURRENCY_FEATURES };
    const probe = (reach: unknown) => validatePhisPaymentProviderProbe({ merchantIdentity: "acct_test", mode: "test", methods: [{ methodKey: "twint", title: "TWINT", features: { ...features, reach } }] } as never,
      { merchantIdentity: "acct_test", mode: "test" }).methods[0]!.features.reach;
    const twint = { customerCountries: ["CH"], minMinor: "50", maxMinor: "500000" };
    expect(probe({ ...twint, extra: 1 })).toEqual(twint);
    expect(probe(TEST_OPEN_REACH)).toEqual(TEST_OPEN_REACH);
    expect(probe({ customerCountries: null, minMinor: "0", maxMinor: null })).toEqual({ customerCountries: null, minMinor: "0", maxMinor: null });
    for (const bad of [
      undefined, null, { ...twint, customerCountries: [] }, { ...twint, customerCountries: ["ch"] }, { ...twint, customerCountries: ["CH", "CH"] },
      { ...twint, minMinor: "600000" }, { ...twint, maxMinor: "0" }, { ...twint, minMinor: 50 }, { customerCountries: null, minMinor: null },
    ]) expect(() => probe(bad)).toThrow();
    expect(phisPaymentReachTakes(twint, "50")).toBe(true);
    expect(phisPaymentReachTakes(twint, "500000")).toBe(true);
    expect(phisPaymentReachTakes(twint, "49")).toBe(false);
    expect(phisPaymentReachTakes(twint, "500001")).toBe(false);
    expect(phisPaymentReachTakes(TEST_OPEN_REACH, "1")).toBe(true);
  });
  it("normalizes a pricing policy and ties the base amount to its lines", () => {
    expect(validatePhisPaymentPricing({ basis: "final", tax: "none" }, { currency: "CHF", minor: "1990" })).toEqual({ basis: "final", tax: "none" });
    expect(() => validatePhisPaymentPricing({ basis: "final", tax: "none", promotionCodes: "none" }, { currency: "CHF", minor: "1990" })).toThrow();
    const line = { reference: "sku-1", description: "Widget", quantity: 3, unitMinor: "1000", taxCategory: "general", providerTaxCodes: { "@phis/stripe/stripe": "txcd_99999999" },
      product: "@acme/licenses:pro-1y", payee: "vendor-7" };
    const policy = { basis: "net", tax: "none", lineItems: [line], shipping: { minor: "500", taxCategory: "shipping" }, discounts: [{ reference: "d1", label: "Deal", minor: "250" }], promotionCodes: "none", customer: null };
    const normalized = validatePhisPaymentPricing(policy, { currency: "CHF", minor: "3250" });
    expect(normalized).toEqual(policy);
    expect(phisPaymentPricingSelector(normalized)).toEqual({ basis: "net", tax: "none", discounts: 1, promotionCodes: "none" });
    // `provider` is no tax handling any more; a line names its product and payee, or null for each.
    expect(() => validatePhisPaymentPricing({ ...policy, tax: "provider" }, { currency: "CHF", minor: "3250" })).toThrow();
    expect((validatePhisPaymentPricing({ ...policy, lineItems: [{ ...line, product: null, payee: null }] }, { currency: "CHF", minor: "3250" }) as unknown as { lineItems: unknown[] }).lineItems[0])
      .toMatchObject({ product: null, payee: null });
    for (const wrong of [{ product: undefined }, { product: "pro-1y" }, { payee: "" }, { payee: "a b" }, { payee: undefined }]) {
      expect(() => validatePhisPaymentPricing({ ...policy, lineItems: [{ ...line, ...wrong }] }, { currency: "CHF", minor: "3250" })).toThrow();
    }
    expect(() => validatePhisPaymentPricing(policy, { currency: "CHF", minor: "3500" })).toThrow();
    expect(() => validatePhisPaymentPricing({ ...policy, discounts: [{ reference: "d1", label: "Deal", minor: "4000" }] }, { currency: "CHF", minor: "1" })).toThrow();
    expect(() => validatePhisPaymentPricing({ ...policy, lineItems: [{ ...line, taxCategory: "luxury" }] }, { currency: "CHF", minor: "3250" })).toThrow();
    expect(() => validatePhisPaymentPricing({ ...policy, lineItems: [{ ...line, quantity: 1.5 }] }, { currency: "CHF", minor: "1750" })).toThrow();
    // A discount may name the lines and the shipping it reduces, each once, and no more than they cost.
    const scoped = { ...policy, discounts: [{ reference: "d1", label: "Deal", minor: "250", lines: ["sku-1", "shipping"] }] };
    expect(validatePhisPaymentPricing(scoped, { currency: "CHF", minor: "3250" })).toEqual(scoped);
    for (const lines of [[], ["sku-2"], ["sku-1", "sku-1"], "sku-1"]) {
      expect(() => validatePhisPaymentPricing({ ...policy, discounts: [{ reference: "d1", label: "Deal", minor: "250", lines }] }, { currency: "CHF", minor: "3250" })).toThrow();
    }
    expect(() => validatePhisPaymentPricing({ ...policy, discounts: [{ reference: "d1", label: "Deal", minor: "600", lines: ["shipping"] }] }, { currency: "CHF", minor: "2900" })).toThrow();
    const customer = { country: "CH", postalCode: "8000", region: null, addressSource: "billing", taxIds: [], name: "Ada Muster", line1: "Bahnhofstrasse 1", line2: null, city: "Zürich" };
    expect(validatePhisPaymentPricing({ ...policy, customer }, { currency: "CHF", minor: "3250" })).toEqual({ ...policy, customer });
    expect(() => validatePhisPaymentPricing({ ...policy, customer: { ...customer, country: "ch" } }, { currency: "CHF", minor: "3250" })).toThrow();
    // A differing shipping address: the main address's keys and limits, kept as given, absent where not stated.
    const shipping = { country: "DE", postalCode: "10115", region: null, name: "Bob", line1: "Street 2", line2: null, city: "Berlin" };
    expect(validatePhisPaymentPricing({ ...policy, customer: { ...customer, shipping } }, { currency: "CHF", minor: "3250" })).toEqual({ ...policy, customer: { ...customer, shipping } });
    expect(validatePhisPaymentPricing({ ...policy, customer: { ...customer, shipping: undefined } }, { currency: "CHF", minor: "3250" })).toEqual({ ...policy, customer });
    for (const wrong of [{ country: "de" }, { line1: "" }, { city: "x".repeat(101) }, { postalCode: undefined }, { phone: "+41" }, { taxIds: [] }, { addressSource: "billing" }, { line1: 5 }]) {
      expect(() => validatePhisPaymentPricing({ ...policy, customer: { ...customer, shipping: { ...shipping, ...wrong } } }, { currency: "CHF", minor: "3250" })).toThrow();
    }
    expect(() => validatePhisPaymentPricing({ ...policy, customer: { ...customer, shipping: null } }, { currency: "CHF", minor: "3250" })).toThrow();
    // Neither the tax calculation's customer nor a Provider's report takes one.
    expect(() => validatePhisPaymentCustomerDetails({ ...customer, shipping })).toThrow();
    expect(validatePhisPaymentCustomerDetails({ ...customer, shipping }, false)).toEqual(customer);
    // `stated`: the customer is required, no promotion code, and the stated tax names its profile and calculation.
    const taxes = { profileKey: "ch-rates", calculationId: "calc-1", businessTaxIds: "reverse-charge" };
    const stated = { ...policy, tax: "stated", customer, taxes };
    expect(validatePhisPaymentPricing(stated, { currency: "CHF", minor: "3250" })).toEqual(stated);
    expect(phisPaymentPricingSelector(validatePhisPaymentPricing(stated, { currency: "CHF", minor: "3250" })).tax).toBe("stated");
    for (const wrong of [{ customer: null }, { promotionCodes: "provider" }, { taxes: undefined }, { taxes: { ...taxes, calculationId: null } },
      { taxes: { ...taxes, businessTaxIds: "exempt" } }, { taxes: { ...taxes, profileKey: "CH" } }, { taxes: { ...taxes, extra: 1 } }]) {
      expect(() => validatePhisPaymentPricing({ ...stated, ...wrong }, { currency: "CHF", minor: "3250" })).toThrow();
    }
    // Only a subscription's recurring terms leave the calculation to Core.
    expect(validatePhisPaymentPricing({ ...stated, taxes: { ...taxes, calculationId: null } }, { currency: "CHF", minor: "3250" }, { recurring: true }))
      .toMatchObject({ taxes: { calculationId: null } });
    // `taxes` belongs to `stated` alone.
    expect(() => validatePhisPaymentPricing({ ...policy, taxes }, { currency: "CHF", minor: "3250" })).toThrow();
  });

  it("keeps the discount reverse-charge for a reverse charge stated under final with a calculation", () => {
    const line = { reference: "app", description: "App", quantity: 1, unitMinor: "12000", taxCategory: "digital-service", providerTaxCodes: null, product: null, payee: null };
    const customer = { country: "AT", postalCode: "1010", region: null, addressSource: "billing", taxIds: [{ type: "eu_vat", value: "ATU13585627" }], name: "Ada GmbH",
      line1: null, line2: null, city: null };
    const reverse = { reference: "reverse-charge", label: "Reverse charge", minor: "2000" };
    const stated = { basis: "final", tax: "stated", lineItems: [line], shipping: null, discounts: [reverse], promotionCodes: "none", customer,
      taxes: { profileKey: "rates", calculationId: "calc-1", businessTaxIds: "reverse-charge" } };
    const amount = { currency: "CHF", minor: "10000" };
    expect(validatePhisPaymentPricing(stated, amount)).toMatchObject({ discounts: [reverse] });
    // Not under net, not without a calculation to check it against (recurring terms: Core states it itself), not outside stated.
    expect(() => validatePhisPaymentPricing({ ...stated, basis: "net" }, amount)).toThrow();
    expect(() => validatePhisPaymentPricing({ ...stated, taxes: { ...stated.taxes, calculationId: null } }, amount, { recurring: true })).toThrow();
    expect(() => validatePhisPaymentPricing({ ...stated, tax: "none", taxes: undefined, customer: null }, amount)).toThrow();
    expect(() => validatePhisPaymentPricing({ ...stated, tax: "merchant-of-record", taxes: undefined }, amount)).toThrow();
  });
  it("requires every key of the customer details, the name and address lines as text or null", () => {
    const customer = { country: "DE", postalCode: "10115", region: "BE", addressSource: "shipping" as const, taxIds: [{ type: "eu_vat", value: "DE123456789" }],
      name: "Ada Muster", line1: "Invalidenstrasse 1", line2: "Hinterhaus", city: "Berlin" };
    expect(validatePhisPaymentCustomerDetails(customer)).toEqual(customer);
    expect(validatePhisPaymentCustomerDetails({ ...customer, name: null, line1: null, line2: null, city: null }))
      .toEqual({ ...customer, name: null, line1: null, line2: null, city: null });
    // A consumer spells every key; a stored or stated object from before the four keys is refused, never completed.
    for (const key of ["name", "line1", "line2", "city"]) {
      const { [key as keyof typeof customer]: _dropped, ...missing } = customer;
      expect(() => validatePhisPaymentCustomerDetails(missing)).toThrow();
      expect(() => validatePhisPaymentCustomerDetails(missing, false)).toThrow();
    }
    for (const wrong of [{ name: "" }, { name: 7 }, { line1: "x".repeat(201) }, { line2: "a\nb" }, { city: "x".repeat(101) }]) {
      expect(() => validatePhisPaymentCustomerDetails({ ...customer, ...wrong })).toThrow();
    }
    expect(validatePhisPaymentCustomerDetails({ ...customer, city: "x".repeat(100), name: "x".repeat(200) })).toMatchObject({ city: "x".repeat(100) });
    // A Provider's report may carry more; only the contract's keys are copied.
    expect(validatePhisPaymentCustomerDetails({ ...customer, phone: "+41" }, false)).toEqual(customer);
    expect(() => validatePhisPaymentCustomerDetails({ ...customer, phone: "+41" })).toThrow();
    expect(normalizePhisPaymentTotals({ total: { currency: "EUR", minor: "100" }, additions: [], customer, presentment: null, instrumentCountry: null }, null).customer).toEqual(customer);
    // The card's issuing country is evidence as reported, upper-case ISO or null, and must be stated.
    expect(normalizePhisPaymentTotals({ total: { currency: "EUR", minor: "100" }, additions: [], customer, presentment: null, instrumentCountry: "DE" }, null).instrumentCountry).toBe("DE");
    for (const instrumentCountry of ["de", "DEU", 7, undefined]) {
      expect(() => normalizePhisPaymentTotals({ total: { currency: "EUR", minor: "100" }, additions: [], customer, presentment: null, instrumentCountry } as never, null)).toThrow();
    }
  });
  it("takes the payer's e-mail as stated, or none", () => {
    expect(validatePhisPaymentCustomerEmail(undefined)).toBeNull();
    expect(validatePhisPaymentCustomerEmail(null)).toBeNull();
    expect(validatePhisPaymentCustomerEmail("Ada.Muster@Example.ch")).toBe("Ada.Muster@Example.ch");
    expect(validatePhisPaymentCustomerEmail(`${"a".repeat(308)}@example.com`)).toHaveLength(320);
    for (const wrong of ["", "ada", "ada@example", "ada muster@example.ch", " ada@example.ch", "ada@exa\u0000mple.ch", `${"a".repeat(309)}@example.com`, 7, {}]) {
      expect(() => validatePhisPaymentCustomerEmail(wrong)).toThrow();
    }
  });
  it("takes the checkout appearance hint as stated, with only #RRGGBB colours and a known border style", () => {
    expect(validatePhisPaymentAppearance(undefined)).toBeNull();
    expect(validatePhisPaymentAppearance(null)).toBeNull();
    expect(validatePhisPaymentAppearance({ buttonColor: "#0aF3b1" })).toEqual({ buttonColor: "#0aF3b1" });
    expect(validatePhisPaymentAppearance({ backgroundColor: "#F3F4F6", buttonColor: "#112233", borderStyle: "pill" }))
      .toEqual({ backgroundColor: "#F3F4F6", buttonColor: "#112233", borderStyle: "pill" });
    for (const wrong of [{ backgroundColor: "#fff" }, { backgroundColor: "#11223344" }, { buttonColor: "rgba(1,2,3,0.5)" }, { buttonColor: "112233" }, { buttonColor: 7 },
      { borderStyle: "square" }, { fontFamily: "Inter" }, { buttonColor: "#112233", extra: 1 }, "#112233", [], 7]) {
      expect(() => validatePhisPaymentAppearance(wrong)).toThrow();
    }
  });
  it("matches a policy against a method's pricing features", () => {
    const features = { bases: ["final", "net"] as const, tax: ["none", "stated"] as const, maxDiscounts: 1, promotionCodes: "alone" as const, flags: 3, merchantOfRecord: null };
    const selector = { basis: "net" as const, tax: "stated" as const, discounts: 1, promotionCodes: "none" as const };
    expect(phisPaymentMethodSupports(features, selector)).toBe(true);
    expect(phisPaymentMethodSupports(features, { ...selector, discounts: 0, promotionCodes: "provider" })).toBe(true);
    expect(phisPaymentMethodSupports(features, { ...selector, promotionCodes: "provider" })).toBe(false);
    expect(phisPaymentMethodSupports({ ...features, promotionCodes: "with-discounts" }, { ...selector, promotionCodes: "provider" })).toBe(true);
    expect(phisPaymentMethodSupports(features, { ...selector, tax: "merchant-of-record" })).toBe(false);
    expect(phisPaymentMethodSupports(features, { ...selector, discounts: 2 })).toBe(false);
  });
  it("constructs callbacks solely from the configured Site origin", () => {
    expect(phisPaymentReturnUrl("https://shop.example/old", "/de/return?order=opaque", "payment-1"))
      .toBe("https://shop.example/de/return?order=opaque&paymentId=payment-1");
    for (const path of ["//evil.example/", "/\\evil.example", "https://evil.example", "/return#bad", "javascript:alert(1)"]) {
      expect(() => phisPaymentReturnUrl("https://shop.example", path, "id")).toThrow();
    }
    expect(() => phisPaymentReturnUrl("http://shop.example", "/return", "id")).toThrow();
  });
  it("hands a Provider only its own Site's named credentials", async () => {
    const profile: PhisPaymentProfile = { key: "sandbox", mode: "test", grants: [], observers: [], siteId: 1, merchantIdentity: "acct_test", revision: 1, enabled: true, retired: false, probedAt: null, features: null, providerKey: "@phis/stripe/stripe", providerAddonId: "@phis/stripe", credentialReferences: {
      apiKey: "site:demo:addon:@phis/stripe:sandbox-api", webhookSecret: "site:demo:addon:@phis/stripe:sandbox-hook",
    } };
    const read = vi.fn(async (ref: string) => ref.endsWith("-api") ? "test-api-value" : "test-webhook-value");
    const context = buildPhisPaymentProviderContext(profile, "demo", read);
    expect(Object.keys(context).sort()).toEqual(["providerKey", "readCredentials"]);
    expect(context.readCredentials).toHaveLength(0);
    expect(await context.readCredentials()).toEqual({ apiKey: "test-api-value", webhookSecret: "test-webhook-value" });
    for (const reference of ["site:other:addon:@phis/stripe:sandbox-api", "site:demo:core:sandbox-api", "site:demo:addon:@phis/mollie:sandbox-api", "addon:@phis/stripe:sandbox-api"]) {
      expect(() => buildPhisPaymentProviderContext({ ...profile, credentialReferences: { apiKey: reference } }, "demo", read)).toThrow();
    }
  });
  it("refuses grants for conditions off the consumer's ladder, undeclared jobs, events or consumers without owner events", () => {
    const provider = { addonId: "@phis/stripe", serviceProviders: [{ serviceKind: "@phis/server/service/payments", providerKey: "@phis/stripe/stripe" }] } as PhisAddonManifestV1;
    const consumer = { addonId: "@test/consumer", requiredCoreCapabilities: ["@phis/server/payments:v1"], levels: 15, duties: [{ bit: 0, label: "Refunds", description: "Refunds payments." }], jobs: [{ id: "settle" }], eventHandlers: [{ event: "payment.changed" }] } as unknown as PhisAddonManifestV1;
    const empty = { requires: [] as unknown[], jobs: [], events: [] };
    const merchant = [{ ladder: "@test/consumer", minLevel: "editor" }, { ladder: "@test/consumer", duty: 0 }];
    const draft = { key: "test", providerKey: "@phis/stripe/stripe", mode: "test", credentialReferences: { apiKey: "site:demo:addon:@phis/stripe:sandbox-api" },
      grants: [{ consumerAddonId: consumer.addonId, operations: ["read", "refund"], merchantActions: { capture: empty, cancel: empty, refund: { ...empty, requires: merchant } } }],
      observers: [] as { observerAddonId: string }[] };
    expect(validatePhisPaymentProfileDraft(draft, "demo", provider, { [consumer.addonId]: consumer })).toEqual(draft);
    const invalid = structuredClone(draft); invalid.grants[0]!.merchantActions.refund.requires = [{ ladder: "@other/addon", minLevel: "manager" }];
    expect(() => validatePhisPaymentProfileDraft(invalid, "demo", provider, { [consumer.addonId]: consumer })).toThrow();
    expect(() => validatePhisPaymentProfileDraft(draft, "demo", provider, { [consumer.addonId]: { ...consumer, eventHandlers: [] } })).toThrow();
    // Who may ask the Provider again for the profile's reach: optional, checked like the others where stated.
    const refresh = structuredClone(draft) as typeof draft & { grants: { merchantActions: Record<string, unknown> }[] };
    refresh.grants[0]!.merchantActions.profileRefresh = { ...empty, requires: merchant };
    expect(validatePhisPaymentProfileDraft(refresh, "demo", provider, { [consumer.addonId]: consumer })).toEqual(refresh);
    refresh.grants[0]!.merchantActions.profileRefresh = { ...empty, requires: [{ ladder: "@test/consumer", duty: 3 }] };
    expect(() => validatePhisPaymentProfileDraft(refresh, "demo", provider, { [consumer.addonId]: consumer })).toThrow();
    refresh.grants[0]!.merchantActions.profileRefresh = { ...empty, roles: [] };
    expect(() => validatePhisPaymentProfileDraft(refresh, "demo", provider, { [consumer.addonId]: consumer })).toThrow();
    // The observers are a list of their own, required, empty where nobody observes.
    const { observers: _observers, ...withoutObservers } = draft;
    expect(() => validatePhisPaymentProfileDraft(withoutObservers, "demo", provider, { [consumer.addonId]: consumer })).toThrow();
  });
  it("grants observing only to an Add-on whose manifest asks, once, and reading through payments:v1", () => {
    const provider = { addonId: "@phis/stripe", serviceProviders: [{ serviceKind: "@phis/server/service/payments", providerKey: "@phis/stripe/stripe" }] } as PhisAddonManifestV1;
    const payout = { addonId: "@test/payout", requiredCoreCapabilities: ["@phis/server/payments:v1"], jobs: [], payments: { observe: { reason: "Pays each vendor its share" } } } as unknown as PhisAddonManifestV1;
    const draft = { key: "test", providerKey: "@phis/stripe/stripe", mode: "test", credentialReferences: { apiKey: "site:demo:addon:@phis/stripe:sandbox-api" },
      grants: [], observers: [{ observerAddonId: payout.addonId }] };
    expect(validatePhisPaymentProfileDraft(draft, "demo", provider, { [payout.addonId]: payout })).toEqual(draft);
    for (const [observers, manifest] of [
      [[{ observerAddonId: payout.addonId }, { observerAddonId: payout.addonId }], payout],
      [[{ observerAddonId: payout.addonId, operations: ["refund"] }], payout],
      [[{ observerAddonId: "@test/unknown" }], payout],
      [draft.observers, { ...payout, payments: undefined }],
      [draft.observers, { ...payout, requiredCoreCapabilities: [] }],
    ] as const) {
      expect(() => validatePhisPaymentProfileDraft({ ...draft, observers }, "demo", provider, { [payout.addonId]: manifest as PhisAddonManifestV1 })).toThrow();
    }
  });
});

describe("what a recorded refund states", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const read = (paidAt: unknown, note: unknown = "Bank transfer") => validatePhisPaymentRecordedRefund(paidAt, note, now);

  it("takes an instant that is not in the future, as UTC", () => {
    expect(read("2026-12-24T13:00:00+01:00")).toEqual({ paidAt: "2026-12-24T12:00:00.000Z", note: "Bank transfer" });
    for (const paidAt of ["2026-12-24T12:00:00.001Z", "2026-12-25T00:00:00Z", "2026-12-24", "2026-12-24T11:00:00", "2026-02-30T00:00:00Z", "2026-12-32T00:00:00Z",
      "0000-01-01T00:00:00Z", "0001-01-01T00:00:00+01:00",
      "yesterday", "", 0, null, undefined, new Date(now)]) {
      expect(() => read(paidAt), String(paidAt)).toThrow(expect.objectContaining({ code: "invalid_input" }));
    }
  });

  it("takes a note of 1 to 500 characters, trimmed", () => {
    expect(read("2026-12-01T00:00:00Z", "  E-banking\nRef 7  ").note).toBe("E-banking\nRef 7");
    expect(read("2026-12-01T00:00:00Z", ` ${"x".repeat(500)} `).note).toHaveLength(500);
    for (const note of ["", "   ", "x".repeat(501), "a\u0000b", "a\ud800b", 7, null, undefined, ["x"]]) {
      expect(() => validatePhisPaymentRecordedRefund("2026-12-01T00:00:00Z", note, now), JSON.stringify(note)).toThrow(expect.objectContaining({ code: "invalid_input" }));
    }
  });
});

describe("Provider UI checkout plans", () => {
  const profile = { providerAddonId: "@phis/stripe", merchantIdentity: "acct", mode: "test" } as unknown as PhisPaymentProfile;
  const payment = { binding: null, merchantIdentity: "acct", record: { mode: "test", amount: { currency: "CHF", minor: "1990" }, capturedMinor: "0", status: "awaiting_customer",
    pricing: { basis: "final", tax: "none", discounts: 0, promotionCodes: "none" }, totals: null } } as never;
  const plan = (over: Record<string, unknown> = {}) => ({ kind: "provider-ui", moduleId: "@phis/stripe/modules/stripe", adapterKey: "embedded-checkout",
    parameters: { publishableKey: "pk_test_1", clientSecret: "cs_test_1" }, expiresAt: null, ...over });
  const observation = (checkout: unknown, status = "awaiting_customer") => ({ merchantIdentity: "acct", mode: "test", binding: { reference: "cs_1", data: {} },
    amount: { currency: "CHF", minor: "1990" }, status, authorizedMinor: "0", capturedMinor: "0", authorizationExpiresAt: null, totals: null, checkout, refunds: [] }) as never;
  const active = ["@phis/stripe/modules/stripe"];
  const check = (checkout: unknown, kind: "redirect" | "provider-ui" = "provider-ui", modules: readonly string[] = active, status = "awaiting_customer") =>
    () => validatePhisPaymentObservation(payment, profile, observation(checkout, status), null, { requestedKind: kind, activeModuleIds: modules });

  it("admits a provider-ui plan of the Provider's own installed Module for a payment created for it", () => {
    expect(check(plan())).not.toThrow();
  });
  it("refuses a plan the payment was not created for, in either direction", () => {
    expect(check(plan(), "redirect")).toThrow();
    expect(check({ kind: "redirect", url: "https://provider.example/pay", expiresAt: null }, "provider-ui")).toThrow();
    expect(check({ kind: "redirect", url: "https://provider.example/pay", expiresAt: null }, "redirect")).not.toThrow();
  });
  it("refuses a foreign, sibling-prefix, bare or not running Module", () => {
    for (const moduleId of ["@other/addon/modules/x", "@phis/stripe-x/modules/stripe", "@phis/stripe", "@phis/stripe/"]) {
      expect(check(plan({ moduleId }), "provider-ui", [moduleId])).toThrow();
    }
    expect(check(plan(), "provider-ui", [])).toThrow();
  });
  it("refuses a plan on a payment that is not awaiting the customer", () => {
    expect(check(plan(), "provider-ui", active, "processing")).toThrow();
  });
  it("limits the parameters", () => {
    const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"]));
    expect(check(plan({ parameters: many }))).toThrow();
    expect(check(plan({ parameters: { a: "x".repeat(2049) } }))).toThrow();
    expect(check(plan({ parameters: { a: "x".repeat(2048) } }))).not.toThrow();
    expect(check(plan({ parameters: { a: "bad\nvalue" } }))).toThrow();
    expect(check(plan({ parameters: { "bad key": "v" } }))).toThrow();
    expect(check(plan({ parameters: { a: 1 } }))).toThrow();
    expect(check(plan({ parameters: null }))).toThrow();
  });
});
