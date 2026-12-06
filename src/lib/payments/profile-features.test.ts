import { describe, expect, it } from "vitest";
import { PhisPaymentCurrencyFeatureFlag, type PhisPaymentProviderV1 } from "@phis/contracts/payments";
import { choosePhisPaymentCollection, phisPaymentDeclaredPolicies, phisPaymentPolicyRecording, probePhisPaymentProfileCurrency } from "./profile-features.ts";
import { TEST_CURRENCY_FEATURES, TEST_EVERY_INTERVAL, testMethodFeatures, testPricingFeatures } from "../../../test/payment-features.ts";

const schedule = { ...TEST_EVERY_INTERVAL, changes: { timings: ["now"], proration: ["time-share"] }, methodReplacement: "provider-page", dunning: "provider", flags: 0 } as const;
const stored = { setup: ["with-payment"], chargeResult: "notified", flags: 0, perPayer: "many", pricing: testPricingFeatures() } as const;
const mor = { countries: ["DE"], taxCategories: ["digital-goods"], businessTaxIds: ["charge"] } as const;

/** A Provider that stores a card under `none`, sells as Merchant of Record without storing, and answers what it is asked. */
function provider() {
  const asked: { basis: string; tax: string; usage: string | undefined }[] = [];
  const answer: Pick<PhisPaymentProviderV1, "probe"> = {
    async probe(input) {
      asked.push({ basis: input.pricing.basis, tax: input.pricing.tax, usage: input.usage });
      const merchant = input.pricing.tax === "merchant-of-record";
      const card = {
        methodKey: "card", title: "Card",
        features: testMethodFeatures({
          pricing: testPricingFeatures({ tax: ["none", "merchant-of-record"], merchantOfRecord: mor }),
          stored: merchant ? null : stored,
          // A one-time probe that says nothing of collection: the recurring one does.
          collection: input.usage === "recurring"
            ? { automatic: merchant ? null : { units: ["month", "year"], maxDays: null }, paymentRequest: TEST_EVERY_INTERVAL, providerManaged: schedule }
            : null,
          currency: merchant ? { ...TEST_CURRENCY_FEATURES, conversion: "mandatory", conversionCurrencies: ["EUR"], conversionCost: "customer", settlementCurrencies: ["CHF"],
            flags: PhisPaymentCurrencyFeatureFlag.SettlementRecords } : { ...TEST_CURRENCY_FEATURES, settlementCurrencies: ["CHF"] },
          documents: merchant ? { kinds: [{ kind: "invoice", flags: 3 }], issuer: { kind: "provider", name: "Sold through Link, LLC", taxId: null } } : null,
        }),
      };
      return { merchantIdentity: "acct_test", mode: "test" as const, methods: [card] };
    },
  };
  return { asked, answer };
}

describe("recording a profile per pricing policy", () => {
  it("asks every policy the methods declare, in both usages, and records provider-managed as not usable", async () => {
    const { asked, answer } = provider();
    const probed = await probePhisPaymentProfileCurrency(answer, { merchantIdentity: null, mode: "test" }, "CHF", () => new AbortController().signal);
    expect(asked).toEqual([
      { basis: "final", tax: "none", usage: undefined },
      { basis: "final", tax: "none", usage: "recurring" },
      { basis: "final", tax: "merchant-of-record", usage: undefined },
      { basis: "final", tax: "merchant-of-record", usage: "recurring" },
    ]);
    expect(probed.policies.map(policy => `${policy.basis}/${policy.tax}`)).toEqual(["final/none", "final/merchant-of-record"]);
    const [none, merchant] = probed.policies;
    expect(none!.collection).toEqual({ automatic: { units: ["month", "year"], maxDays: null }, paymentRequest: TEST_EVERY_INTERVAL, providerManaged: null });
    expect(merchant!.collection).toEqual({ automatic: null, paymentRequest: TEST_EVERY_INTERVAL, providerManaged: null });
    expect(merchant!.currency.conversion).toBe("mandatory");
    expect(merchant!.currency.flags).toBe(PhisPaymentCurrencyFeatureFlag.SettlementRecords);
    expect(merchant!.documents?.issuer.name).toBe("Sold through Link, LLC");
    expect(merchant!.merchantOfRecord).toEqual(mor);
    expect(none!.merchantOfRecord).toEqual(mor);
  });

  it("refuses an answer for another merchant than the first", async () => {
    const { answer } = provider();
    let calls = 0;
    const turncoat: Pick<PhisPaymentProviderV1, "probe"> = { async probe(input) {
      const probe = await answer.probe(input);
      return calls++ === 0 ? probe : { ...probe, merchantIdentity: "acct_other" };
    } };
    await expect(probePhisPaymentProfileCurrency(turncoat, { merchantIdentity: null, mode: "test" }, "CHF", () => new AbortController().signal)).rejects.toThrow();
  });

  it("names final/none first and every declared basis and tax once", () => {
    const method = (bases: ("final" | "net")[], tax: ("none" | "stated" | "merchant-of-record")[]) => ({ methodKey: null, title: "m",
      features: testMethodFeatures({ pricing: testPricingFeatures({ bases, tax }) }) });
    expect(phisPaymentDeclaredPolicies([method(["final", "net"], ["none", "stated"]), method(["final"], ["none"])]).map(p => `${p.basis}/${p.tax}`))
      .toEqual(["final/none", "final/stated", "net/none", "net/stated"]);
  });

  it("records a policy's reach as the union over its methods", () => {
    const method = (methodKey: string, reach: { customerCountries: string[] | null; minMinor: string | null; maxMinor: string | null }) =>
      ({ methodKey, title: methodKey, features: testMethodFeatures({ reach }) });
    const policy = { basis: "final" as const, tax: "none" as const };
    const twint = method("twint", { customerCountries: ["CH"], minMinor: "50", maxMinor: "500000" });
    const sepa = method("sepa", { customerCountries: ["DE", "CH"], minMinor: "100", maxMinor: "99999999" });
    expect(phisPaymentPolicyRecording(policy, [twint, sepa], []).reach).toEqual({ customerCountries: ["CH", "DE"], minMinor: "50", maxMinor: "99999999" });
    // A method that states no limit makes the policy's limit none.
    const card = method("card", { customerCountries: null, minMinor: "50", maxMinor: null });
    expect(phisPaymentPolicyRecording(policy, [twint, card], []).reach).toEqual({ customerCountries: null, minMinor: "50", maxMinor: null });
    // Without a usable method nobody is reached.
    expect(phisPaymentPolicyRecording(policy, [], []).reach).toEqual({ customerCountries: [], minMinor: null, maxMinor: null });
  });

  it("records automatic collection under stated only for a method whose stored charges carry the stated tax", () => {
    const policy = { basis: "net" as const, tax: "stated" as const };
    const pricing = testPricingFeatures({ bases: ["final", "net"], tax: ["none", "stated"] });
    const collection = { automatic: TEST_EVERY_INTERVAL, paymentRequest: TEST_EVERY_INTERVAL, providerManaged: null };
    const method = (storedPricing: typeof pricing | null) => ({ methodKey: "card", title: "Card",
      features: testMethodFeatures({ pricing, collection, stored: storedPricing ? { ...stored, pricing: storedPricing } : null }) });
    // A stored charge that carries only final prices without tax: the customer pays each period on a checkout.
    const finalOnly = phisPaymentPolicyRecording(policy, [method(testPricingFeatures())], []);
    expect(finalOnly.collection).toEqual({ automatic: null, paymentRequest: TEST_EVERY_INTERVAL, providerManaged: null });
    expect(choosePhisPaymentCollection({ currency: "CHF", probedAt: "2026-12-06T00:00:00.000Z", policies: [finalOnly] }, policy, { unit: "month", count: 1 },
      ["automatic", "payment-request"])?.mode).toBe("payment-request");
    // One that charges the stated tax in full (`stated` in `stored.pricing`): renewed without the customer.
    const carries = phisPaymentPolicyRecording(policy, [method(pricing)], []);
    expect(choosePhisPaymentCollection({ currency: "CHF", probedAt: "2026-12-06T00:00:00.000Z", policies: [carries] }, policy, { unit: "month", count: 1 },
      ["automatic", "payment-request"])?.mode).toBe("automatic");
  });

  it("answers no mode without a recording of the policy", () => {
    expect(choosePhisPaymentCollection(null, { basis: "final", tax: "none" }, { unit: "month", count: 1 }, ["automatic"])).toBeNull();
  });

  it("answers invoice last, only where the consumer lists it, for every interval and without a recording", () => {
    const every = { units: ["day", "week", "month", "year"], maxDays: null };
    expect(choosePhisPaymentCollection(null, { basis: "final", tax: "none" }, { unit: "year", count: 5 }, ["invoice"])).toEqual({ mode: "invoice", features: every });
    expect(choosePhisPaymentCollection(null, { basis: "net", tax: "stated" }, { unit: "day", count: 1 }, ["automatic", "payment-request"])).toBeNull();
  });
});
