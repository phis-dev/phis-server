import { randomUUID } from "node:crypto";
import { settlePhisPaymentRefund } from "@/lib/payments/refund-settle";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PhisBillingDocumentIssueInput } from "@phis/contracts/billing";
import {
  PhisPaymentAdditionFlag, PhisPaymentSubscriptionFlag, type PhisPaymentAddition, type PhisPaymentCustomerDetails, type PhisPaymentLineItem, type PhisPaymentPricing,
  type PhisPaymentProviderCommand, type PhisPaymentProviderExecution, type PhisPaymentProviderObservation, type PhisPaymentProviderV1, type PhisPaymentSubscription,
} from "@phis/contracts/payments";
import {
  PHIS_TAX_RATES_PROVIDER_KEY, PhisTaxCalculationFlag, PhisTaxRateFlag, type PhisTaxCalculateInput, type PhisTaxCalculation, type PhisTaxProviderExecution, type PhisTaxProviderV1,
} from "@phis/contracts/taxes";
import { PhisPaymentEngine } from "@/lib/payments/engine";
import { collectPhisPaymentRecords } from "@/lib/payments/records";
import { phisPaymentTaxRecorder } from "@/lib/payments/tax";
import type { PhisPaymentAccountingNotice } from "@/lib/payments/types";
import { PhisTaxEngine } from "@/lib/taxes/engine";
import { addPhisTaxRegistrations, confirmPhisTaxRateChange, proposePhisTaxRateChange, recordPhisTaxRatesFeatures } from "@/lib/taxes/rate-table";
import { PhisTaxError } from "@/lib/taxes/validation";
import { createPhisBillingSeries, issuePhisBillingDocument, type PhisBillingActor } from "@/lib/billing/documents";
import { PhisBillingError } from "@/lib/billing/validation";
import { TEST_ALL_METHOD_FLAGS, TEST_CURRENCY_FEATURES, TEST_EVERY_INTERVAL, TEST_OPEN_REACH, testPricingFeatures } from "../../test/payment-features.ts";
import { billingContent } from "../../test/billing-fixtures";
import { allowPhisBillingSource } from "./billing.mts";
import { readPhisPaymentProfile, recordPhisPaymentProfileFeatures, setPhisPaymentProfileEnabled, writePhisPaymentProfile } from "./payments.mts";
import { readPhisTaxProfile, recordPhisTaxProfileFeatures, setPhisTaxProfileState, writePhisTaxGrant, writePhisTaxProfile } from "./taxes.mts";
import { closePhiTestPool, createPhiTestSite, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";

const providerBinding = vi.hoisted(() => ({ addonId: "@pgtest/stated-provider", factory: null as null | (() => unknown) }));
vi.mock("@/lib/addons/services.ts", () => ({ resolvePhisServiceProvider: async () => ({ addonId: providerBinding.addonId, factory: providerBinding.factory }) }));
vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));

const SHOP = "@pgtest/stated-shop";
const UNTAXED = "@pgtest/stated-untaxed";
const SERVICE = "@pgtest/stated-tax-service";
const INVOICES = "@pgtest/stated-invoices";
const ADDONS = [providerBinding.addonId, SHOP, UNTAXED, SERVICE, INVOICES];
const DAY = 86_400_000;

const item = (reference: string, unitMinor: string, taxCategory: PhisPaymentLineItem["taxCategory"] = "general", quantity = 1): PhisPaymentLineItem =>
  ({ reference, description: reference, quantity, unitMinor, taxCategory, providerTaxCodes: null, product: null, payee: null });
const customer = (country = "CH"): PhisPaymentCustomerDetails =>
  ({ country, postalCode: "8000", region: null, addressSource: "billing", taxIds: [], name: "Ada Muster", line1: null, line2: null, city: null });
const LINES = [item("print", "5000", "general", 2), item("ebook", "3000", "reduced-goods")];
const SHIPPING = { minor: "1000", taxCategory: "shipping" as const };
const DISCOUNTS = [{ reference: "ten", label: "Ten percent", minor: "1400" }];
const inclusive = (addition: PhisPaymentAddition) => (addition.flags & PhisPaymentAdditionFlag.Inclusive) !== 0;
const code = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { return error instanceof PhisTaxError || error instanceof PhisBillingError ? error.code : (error as { code?: string }).code ?? String(error); }
  return "accepted";
};

/**
 * A Provider that charges what it is told under `stated`: the base plus the exclusive stated tax, the stated
 * discounts and shipping as its additions, no tax of its own; it reports the stated tax back as given where
 * `echo` is set (as `@phis/stripe` does). A refund comes back with a tax addition of its own, which Core does not
 * take under `stated`.
 */
class StatedProvider implements PhisPaymentProviderV1 {
  echo = false;
  /** Offers `provider-ui` and answers a payment or set-up created for it with this plan. */
  uiPlan: { kind: "provider-ui"; moduleId: string; adapterKey: string; parameters: Record<string, string>; expiresAt: string | null } | null = null;
  states = new Map<string, PhisPaymentProviderObservation>();
  stores = new Map<string, string>();
  commands: Omit<PhisPaymentProviderCommand, "signal">[] = [];
  async probe() {
    const pricing = testPricingFeatures({ bases: ["final", "net"], tax: ["none", "stated"], maxDiscounts: 2, promotionCodes: "none", collectsCustomerDetails: true });
    return { merchantIdentity: "acct_stated", mode: "test" as const, methods: [{ methodKey: "card", title: "Card", features: {
      captureModes: ["automatic", "manual"] as const, checkoutKinds: this.uiPlan ? ["redirect", "provider-ui"] as const : ["redirect"] as const, flags: TEST_ALL_METHOD_FLAGS, pricing, currency: TEST_CURRENCY_FEATURES,
      reach: TEST_OPEN_REACH, stored: { setup: this.uiPlan ? ["with-payment", "alone"] as const : ["with-payment"] as const, chargeResult: "immediate" as const, flags: 0, perPayer: "many" as const, pricing },
      collection: { automatic: TEST_EVERY_INTERVAL, paymentRequest: TEST_EVERY_INTERVAL, providerManaged: null } } }] };
  }
  private totals(command: { amount: { currency: string; minor: string }; pricing: PhisPaymentPricing; statedTaxes: readonly PhisPaymentAddition[] | null }) {
    const extra = (command.statedTaxes ?? []).filter(addition => !inclusive(addition)).reduce((sum, addition) => sum + BigInt(addition.minor), BigInt(0));
    const additions: PhisPaymentAddition[] = "lineItems" in command.pricing ? [
      ...(command.pricing.shipping ? [{ kind: "shipping" as const, minor: command.pricing.shipping.minor, label: "Shipping", flags: PhisPaymentAdditionFlag.Inclusive,
        rate: null, jurisdiction: null, collectedBy: "merchant" as const, code: null }] : []),
      ...command.pricing.discounts.map(discount => ({ kind: "discount" as const, minor: discount.minor, label: discount.label, flags: 0, rate: null, jurisdiction: null,
        collectedBy: "merchant" as const, code: discount.reference })),
    ] : [];
    if (this.echo) additions.push(...(command.statedTaxes ?? []));
    return { total: { currency: command.amount.currency, minor: (BigInt(command.amount.minor) + extra).toString() }, additions, customer: null, presentment: null,
      instrumentCountry: "CH" };
  }
  async execute(command: PhisPaymentProviderCommand): Promise<PhisPaymentProviderExecution> {
    this.commands.push(structuredClone({ ...command, signal: undefined }) as Omit<PhisPaymentProviderCommand, "signal">);
    if (command.action === "create" || command.action === "charge") {
      const charged = command.action === "charge";
      const totals = this.totals(command);
      const state: PhisPaymentProviderObservation = { binding: { reference: `remote-${command.paymentId}`, data: { id: command.paymentId } }, merchantIdentity: "acct_stated",
        mode: "test", status: charged ? "captured" : "awaiting_customer", amount: command.amount, authorizedMinor: "0", capturedMinor: charged ? totals.total.minor : "0",
        authorizationExpiresAt: null, totals, refunds: [],
        checkout: charged ? null : command.action === "create" && command.checkoutKind === "provider-ui" && this.uiPlan ? structuredClone(this.uiPlan)
          : { kind: "redirect", url: "https://provider.example/checkout", expiresAt: null } };
      this.states.set(command.paymentId, state);
      if (command.action === "create" && command.store) this.stores.set(command.paymentId, command.store.payerReference);
      return { outcome: "applied", observation: structuredClone(state) };
    }
    const state = this.states.get(command.paymentId)!;
    if (command.action === "refund") state.refunds = [...state.refunds, { operationId: command.operationId, minor: command.minor, status: "succeeded",
      binding: { reference: randomUUID(), data: {} }, additions: [{ kind: "tax", minor: "9", label: "Provider's idea", flags: 0, rate: null, jurisdiction: null, collectedBy: "merchant", code: null }] }];
    return { outcome: "applied", observation: structuredClone(state) };
  }
  setupKinds: Array<string | undefined> = [];
  async setupStoredMethod(input: { storedMethodId: string; returnUrl: string; checkoutKind?: string }) {
    this.setupKinds.push(input.checkoutKind);
    return { outcome: "applied" as const, binding: { reference: `setup-${input.storedMethodId}`, data: {} },
      checkout: this.uiPlan ?? { kind: "redirect" as const, url: "https://provider.example/setup", expiresAt: null } };
  }
  customerPays(paymentId: string) {
    const state = this.states.get(paymentId)!;
    state.status = "captured"; state.capturedMinor = state.totals!.total.minor; state.checkout = null;
    if (this.stores.has(paymentId)) state.storedMethod = { binding: { reference: `pm-${randomUUID()}`, data: {} }, display: { title: "Visa", hint: "ends 4242" },
      status: "active", expiresAt: null };
  }
  async observe({ binding }: Parameters<PhisPaymentProviderV1["observe"]>[0]) { return structuredClone(this.states.get(binding.data.id!)!); }
  async recover({ command }: Parameters<PhisPaymentProviderV1["recover"]>[0]): Promise<PhisPaymentProviderExecution> {
    const state = this.states.get(command.paymentId);
    return state ? { outcome: "applied", observation: structuredClone(state) } : { outcome: "unknown" };
  }
  async verifyNotification() { return { outcome: "irrelevant" as const }; }
}

/** A tax service at 8 % on every line; the first record answer of a payment is lost, its recovery finds it. */
class FakeTaxService implements PhisTaxProviderV1 {
  recorded = new Map<string, string>();
  loseNext = true;
  async probe(): ReturnType<PhisTaxProviderV1["probe"]> { throw new Error("not used"); }
  async calculate(input: Parameters<PhisTaxProviderV1["calculate"]>[0]) {
    return { outcome: "calculated" as const, binding: { reference: `calc_${randomUUID()}`, data: {} }, expiresAt: new Date(Date.now() + 7 * DAY).toISOString(),
      lines: input.lines.map(line => ({ reference: line.reference, taxCategory: line.taxCategory, amountMinor: line.amountMinor,
        taxMinor: String(Math.round(Number(line.amountMinor) * 8 / 100)), rate: "8", jurisdiction: "CH", taxability: "taxable" as const })) };
  }
  async record(command: Parameters<PhisTaxProviderV1["record"]>[0]): Promise<PhisTaxProviderExecution> {
    this.recorded.set(command.providerIdempotencyKey, `tx_${command.transactionId}`);
    if (this.loseNext) { this.loseNext = false; throw new Error("connection reset"); }
    return { outcome: "applied", binding: { reference: this.recorded.get(command.providerIdempotencyKey)!, data: {} } };
  }
  async reverse(command: Parameters<PhisTaxProviderV1["reverse"]>[0]): Promise<PhisTaxProviderExecution> {
    return { outcome: "applied", binding: { reference: `rev_${command.transactionId}`, data: {} } };
  }
  async recover(input: Parameters<PhisTaxProviderV1["recover"]>[0]): Promise<PhisTaxProviderExecution> {
    const found = this.recorded.get(input.command.providerIdempotencyKey);
    return found ? { outcome: "applied", binding: { reference: found, data: {} } } : { outcome: "unknown" };
  }
}

describe("payments under stated tax", () => {
  let site: PhiTestSite;
  let pool: Pool;
  const remote = new StatedProvider();
  const service = new FakeTaxService();
  const signal = new AbortController().signal;

  let activeModules: readonly string[] = [];
  const payments = (consumerAddonId = SHOP) => new PhisPaymentEngine({ pool, scope: { siteId: site.id, siteKey: site.key, consumerAddonId }, signal,
    publicBaseUrl: async () => `https://${site.key}.invalid`, resolveProvider: async () => remote, merchantAuthorized: async () => true,
    resolveTaxProvider: async () => service, activeModuleIds: async () => activeModules });
  const taxes = (consumerAddonId = SHOP) => new PhisTaxEngine({ pool, scope: { siteId: site.id, siteKey: site.key, consumerAddonId }, signal,
    resolveProvider: async () => service, merchantAuthorized: async () => true });
  const collect = () => collectPhisPaymentRecords({ pool, signal, resolveProvider: async () => remote,
    recordTax: phisPaymentTaxRecorder({ pool, resolveProvider: async () => service }) });
  const calculate = (overrides: Partial<PhisTaxCalculateInput> = {}) => taxes().calculate({ profileKey: "rates", reference: `order-${randomUUID()}`, currency: "CHF",
    basis: "net", customer: customer(), businessTaxIds: "charge", lineItems: LINES, shipping: SHIPPING, discounts: DISCOUNTS, evidence: { ipCountry: "CH" }, ...overrides });
  const stated = (calculation: PhisTaxCalculation, overrides: Record<string, unknown> = {}): PhisPaymentPricing => ({ basis: calculation.basis, tax: "stated",
    lineItems: LINES, shipping: SHIPPING, discounts: DISCOUNTS, promotionCodes: "none", customer: customer(),
    taxes: { profileKey: calculation.profileKey, calculationId: calculation.id, businessTaxIds: "charge" }, ...overrides } as PhisPaymentPricing);
  const create = (calculation: PhisTaxCalculation, overrides: Record<string, unknown> = {}) => ({ profileKey: "sandbox", reference: `order-${randomUUID()}`,
    idempotencyKey: randomUUID(), amount: calculation.base, pricing: stated(calculation), description: "Order", captureMode: "automatic" as const, methodKey: "card",
    checkoutKind: "redirect" as const, returnPath: "/return", ...overrides });
  const tasks = async (paymentId: string) => (await pool.query<{ kind: string; refund_id: string | null; state: string; last_error: string | null }>(
    "SELECT kind, refund_id::text, state, last_error FROM phis.payment_record_tasks WHERE payment_id = $1 ORDER BY id", [paymentId])).rows;
  /** A paid order under `stated`, with its tax recorded. */
  async function paid(overrides: Partial<PhisTaxCalculateInput> = {}) {
    const calculation = await calculate(overrides);
    const api = payments();
    const created = await api.create(create(calculation));
    remote.customerPays(created.payment.id);
    await api.refresh(created.payment.id);
    await collect();
    return { api, calculation, payment: (await api.get(created.payment.id))! };
  }

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("stated");
    providerBinding.factory = () => remote;
    await pool.query("UPDATE phis.sites SET time_zone = 'Europe/Zurich' WHERE id = $1", [site.id]);
    for (const addon of ADDONS) {
      await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
        VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);
      await pool.query("INSERT INTO phis.site_server_addons (site_id, addon_id, configuration_status) VALUES ($1, $2, 'ready')", [site.id, addon]);
    }
    const policy = { requires: [], jobs: [], events: [] };
    const operations = ["read", "create", "complete", "refresh", "capture", "cancel", "refund", "method-store", "method-read", "subscription-read",
      "subscription-create", "subscription-cancel", "subscription-change"] as const;
    const profile = await writePhisPaymentProfile(pool, site.id, providerBinding.addonId, { key: "sandbox", providerKey: "@pgtest/stated-provider/test", mode: "test",
      credentialReferences: {}, observers: [], grants: [SHOP, UNTAXED].map(consumerAddonId => ({ consumerAddonId, operations: [...operations],
        merchantActions: { capture: policy, cancel: policy, refund: policy, subscriptionEnd: policy, subscriptionPrice: policy } })) }, false);
    await recordPhisPaymentProfileFeatures(pool, profile, "acct_stated", "test", "CHF", []);
    await setPhisPaymentProfileEnabled(pool, (await readPhisPaymentProfile(pool, site.id, "sandbox"))!, true);

    const rates = await writePhisTaxProfile(pool, site.id, null, { key: "rates", providerKey: PHIS_TAX_RATES_PROVIDER_KEY, mode: "live", homeCountry: "CH",
      credentialReferences: {} }, false);
    await recordPhisTaxRatesFeatures(pool, rates);
    await addPhisTaxRegistrations(pool, site.id, "rates", { jurisdictions: ["CH"], kind: "domestic", taxId: "CHE-123.456.788 MWST", activeFrom: "2024-01-01", expiresAt: null });
    await addPhisTaxRegistrations(pool, site.id, "rates", { jurisdictions: ["AT"], kind: "oss-non-union", taxId: null, activeFrom: "2024-01-01", expiresAt: null });
    for (const row of [
      { country: "CH", region: null, category: "*", taxability: "taxable", rate: "8.1", jurisdiction: "CH", label: "MWST", flags: 0 },
      { country: "CH", region: null, category: "reduced-goods", taxability: "taxable", rate: "2.6", jurisdiction: "CH", label: "MWST", flags: 0 },
      { country: "*", region: null, category: "general", taxability: "zero-rated", rate: "0", jurisdiction: "CH", label: "Export", flags: 0 },
      // A business customer in AT is reverse-charged for a digital service (decision 12's case).
      { country: "AT", region: null, category: "digital-service", taxability: "taxable", rate: "20", jurisdiction: "AT", label: "USt", flags: PhisTaxRateFlag.ReverseChargeEligible },
    ]) {
      const change = await proposePhisTaxRateChange(pool, site.id, "rates", { kind: "open", row, validFrom: "2024-01-01" }, { kind: "operator" });
      await confirmPhisTaxRateChange(pool, site.id, change.id, { kind: "operator" });
    }
    await setPhisTaxProfileState(pool, (await readPhisTaxProfile(pool, site.id, "rates"))!, "enabled");
    await writePhisTaxGrant(pool, site.id, "rates", { consumerAddonId: SHOP, operations: ["calculate", "record", "reverse", "read"], merchantActions: {} });
    await writePhisTaxGrant(pool, site.id, "rates", { consumerAddonId: INVOICES, operations: ["calculate", "record", "reverse", "read"], merchantActions: {} });
    for (const [key, mode] of [["service", "test"], ["live-service", "live"]] as const) {
      const remoteProfile = await writePhisTaxProfile(pool, site.id, SERVICE, { key, providerKey: `${SERVICE}/tax`, mode, homeCountry: "CH", credentialReferences: {} }, false);
      await recordPhisTaxProfileFeatures(pool, remoteProfile, "acct_tax", { bases: ["final", "net"], categories: ["general", "reduced-goods", "shipping"],
        businessTaxIds: ["charge"], registrations: [], location: [{ country: "*", requires: [] }], calculationSeconds: 14 * 86_400, maxPartialReversals: 30, flags: 0 });
      await setPhisTaxProfileState(pool, (await readPhisTaxProfile(pool, site.id, key))!, "enabled");
      await writePhisTaxGrant(pool, site.id, key, { consumerAddonId: SHOP, operations: ["calculate", "record", "reverse", "read"], merchantActions: {} });
    }
    await allowPhisBillingSource(pool, site.id, SHOP, ["invoice", "credit-note"]);
    await createPhisBillingSeries(site.id, { key: "invoice", label: "Invoices", template: "ST-{YYYY}-{xxxx}", reset: "yearly", kinds: ["invoice", "credit-note"],
      sources: [SHOP] }, [SHOP]);
  });

  afterAll(async () => {
    if (site) {
      // Fixture-only teardown; the product keeps its ledger and its payments.
      await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1 AND corrects_id IS NOT NULL", [site.id]);
      await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.tax_transaction_lines WHERE transaction_id IN (SELECT id FROM phis.tax_transactions WHERE site_id = $1)", [site.id]);
      await pool.query("DELETE FROM phis.tax_operations WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1 AND kind = 'reversal'", [site.id]);
      await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1", [site.id]);
      for (const table of ["addon_event_outbox", "payment_record_tasks", "payment_settlements", "payment_subscription_changes"]) {
        await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
      }
      await pool.query("DELETE FROM phis.payment_subscription_periods WHERE subscription_id IN (SELECT id FROM phis.payment_subscriptions WHERE site_id = $1)", [site.id]);
      await pool.query("DELETE FROM phis.payment_subscriptions WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.payment_refunds WHERE payment_id IN (SELECT id FROM phis.payments WHERE site_id = $1)", [site.id]);
      await pool.query("DELETE FROM phis.payment_operations WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.payment_stored_methods WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.payments WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.payment_profiles WHERE site_id = $1", [site.id]);
      for (const table of ["tax_calculations", "tax_id_checks", "tax_rate_changes", "tax_rates", "tax_registrations", "tax_profile_grants", "tax_profiles"]) {
        await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
      }
    }
    await dropPhiTestSites();
    for (const addon of ADDONS) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await closePhiTestPool();
  });

  it("charges a checked calculation as stated, and refuses one made for something else, expired, recorded or stated twice", async () => {
    const calculation = await calculate();
    const api = payments();
    // Made for another customer, or by a consumer the tax profile is not granted to.
    expect(await code(api.create(create(calculation, { pricing: stated(calculation, { customer: customer("LI") }) })))).toBe("tax_calculation_mismatch");
    expect(await code(payments(UNTAXED).create(create(calculation)))).toBe("tax_unavailable");
    // A tax service's profile in another mode than the payment's never records a test payment's tax.
    const live = await calculate({ profileKey: "live-service" });
    expect(await code(api.create(create(live)))).toBe("tax_unavailable");

    const created = await api.create(create(calculation));
    const command = remote.commands.at(-1) as Extract<PhisPaymentProviderCommand, { action: "create" }>;
    expect(command.statedTaxes).toEqual(calculation.additions);
    expect(calculation.additions.every(addition => !inclusive(addition) && addition.collectedBy === "merchant")).toBe(true);
    // One calculation is stated by one payment that may still be captured; and it is Core's to record.
    expect(await code(api.create(create(calculation)))).toBe("active_attempt_exists");
    expect(await code(taxes().record({ calculationId: calculation.id, idempotencyKey: randomUUID() }))).toBe("invalid_state");

    // The Provider charges the base and the exclusive stated tax; Core keeps the stated tax in the totals.
    await api.refresh(created.payment.id);
    const observed = (await api.get(created.payment.id))!;
    expect(observed.totals!.total).toEqual(calculation.total);
    expect(observed.totals!.additions.filter(addition => addition.kind === "tax")).toEqual(calculation.additions);
    expect(observed.taxTransactionId).toBeNull();
    // A Provider that reports the stated tax back as given is taken, and the tax is kept once.
    remote.echo = true;
    const echoed = await api.create(create(await calculate()));
    remote.echo = false;
    await api.refresh(echoed.payment.id);
    expect((await api.get(echoed.payment.id))!.totals!.additions.filter(addition => addition.kind === "tax")).toHaveLength(calculation.additions.length);

    // A Provider that adds a tax of its own under `stated` is refused.
    const other = await calculate();
    const refused = await api.create(create(other));
    const totals = remote.states.get(refused.payment.id)!.totals!;
    totals.additions = [...totals.additions.filter(addition => addition.kind !== "tax"), { kind: "tax", minor: "1", label: "Tax", flags: 0, rate: null,
      jurisdiction: null, collectedBy: "merchant", code: null }];
    expect(await code(api.refresh(refused.payment.id))).toBe("provider_unavailable");

    const expired = await calculate();
    await pool.query(`UPDATE phis.tax_calculations SET record = jsonb_set(record, '{expiresAt}', '"2020-01-01T00:00:00.000Z"'), expires_at = '2020-01-01T00:00:00Z'
      WHERE id = $1`, [expired.id]);
    expect(await code(api.create(create(expired)))).toBe("tax_calculation_expired");
  });

  it("states a reverse charge under final as the reserved discount, checked against the calculation's reduction", async () => {
    const business = { ...customer("AT"), taxIds: [{ type: "eu_vat", value: "ATU13585627" }] } as PhisPaymentCustomerDetails;
    const app = [item("app", "12000", "digital-service")];
    const calculation = await calculate({ basis: "final", businessTaxIds: "reverse-charge", customer: business, lineItems: app, shipping: null, discounts: [] });
    expect(calculation.flags & PhisTaxCalculationFlag.ReverseCharge).toBe(PhisTaxCalculationFlag.ReverseCharge);
    // The gross price less its tax share: 12000 less 20/120 of it.
    expect(calculation.base.minor).toBe("10000");
    const api = payments();
    const pricing = (discounts: { reference: string; label: string; minor: string }[], basis = "final") => stated(calculation, { basis, customer: business, lineItems: app,
      shipping: null, discounts, taxes: { profileKey: "rates", calculationId: calculation.id, businessTaxIds: "reverse-charge" } });
    const reverse = (minor: string) => ({ reference: "reverse-charge", label: "Reverse charge", minor });
    // Without the reduction the lines do not add up to the base; a reduction other than the calculation's is no reverse charge.
    expect(await code(api.create(create(calculation, { amount: { currency: "CHF", minor: "12000" }, pricing: pricing([]) })))).toBe("tax_calculation_mismatch");
    expect(await code(api.create(create(calculation, { amount: { currency: "CHF", minor: "10001" }, pricing: pricing([reverse("1999")]) })))).toBe("tax_calculation_mismatch");
    // The reference is reserved: under any other basis or handling it is refused, and a calculation is never asked for it.
    expect(await code(api.create(create(calculation, { pricing: pricing([reverse("2000")], "net") })))).toBe("invalid_input");
    expect(await code(api.create({ ...create(calculation), amount: { currency: "CHF", minor: "10000" }, pricing: { ...pricing([reverse("2000")]), tax: "merchant-of-record" } as never })))
      .toBe("invalid_input");
    expect(await code(calculate({ basis: "final", businessTaxIds: "reverse-charge", customer: business, lineItems: app, shipping: null, discounts: [reverse("2000")] })))
      .toBe("invalid_input");

    const created = await api.create(create(calculation, { pricing: pricing([reverse("2000")]) }));
    expect(created.payment).toMatchObject({ amount: { minor: "10000" } });
    expect(created.payment.pricing).toMatchObject({ discounts: [reverse("2000")] });
  });

  it("records the sale when the payment is captured, posted then, and names it on the payment once", async () => {
    const calculation = await calculate();
    const api = payments();
    const created = await api.create(create(calculation));
    remote.customerPays(created.payment.id);
    await api.refresh(created.payment.id);
    expect(await tasks(created.payment.id)).toEqual([{ kind: "tax", refund_id: null, state: "pending", last_error: null }]);
    const before = (await api.get(created.payment.id))!;
    await collect();
    const after = (await api.get(created.payment.id))!;
    expect(after.taxTransactionId).not.toBeNull();
    expect(after.version).toBe(before.version + 1);
    expect(await tasks(created.payment.id)).toEqual([{ kind: "tax", refund_id: null, state: "done", last_error: null }]);
    const sale = (await taxes().getTransaction(after.taxTransactionId!))!;
    expect(sale).toMatchObject({ kind: "sale", mode: "test", calculationId: calculation.id, payment: { paymentId: created.payment.id, refundId: null },
      evidence: { ipCountry: "CH", instrumentCountry: "CH" }, tax: calculation.tax, total: calculation.total });
    const factAt = (await pool.query<{ fact_at: Date }>("SELECT fact_at FROM phis.payment_record_tasks WHERE payment_id = $1", [created.payment.id])).rows[0]!.fact_at;
    expect(sale.postedAt).toBe(factAt.toISOString());
    // The consumer learns it from `payment.changed`.
    const events = (await pool.query<{ payload: { version: number } }>(`SELECT payload FROM phis.addon_event_outbox
      WHERE payment_id = $1 AND event = 'payment.changed' ORDER BY id`, [created.payment.id])).rows;
    expect(events.at(-1)!.payload.version).toBe(after.version);
    // Run again, nothing more is recorded.
    await collect();
    expect((await taxes().listTransactions({ reference: calculation.reference })).map(entry => entry.id)).toEqual([sale.id]);
  });

  it("states and records the order's copy of the Review step's calculation under the order's reference", async () => {
    const review = await calculate({ reference: `review-${randomUUID()}` });
    const order = await calculate({ reference: `order-${randomUUID()}` });
    expect(order.id).not.toBe(review.id);
    expect(order).toEqual({ ...review, id: order.id, reference: order.reference });
    const api = payments();
    const created = await api.create(create(order));
    // One payment that may still capture per calculation, each copy its own.
    expect(await code(api.create(create(order)))).toBe("active_attempt_exists");
    remote.customerPays(created.payment.id);
    await api.refresh(created.payment.id);
    await collect();
    const sale = (await taxes().getTransaction((await api.get(created.payment.id))!.taxTransactionId!))!;
    expect(sale).toMatchObject({ kind: "sale", calculationId: order.id, reference: order.reference, tax: review.tax, total: review.total });
    expect(await taxes().listTransactions({ reference: review.reference })).toEqual([]);
  });

  it("reverses a refund once it succeeded: by the lines it names, or in proportion, and carries the reversal's tax", async () => {
    const { api, payment, calculation } = await paid();
    const ebook = calculation.lines.find(line => line.reference === "ebook")!;
    const ebookPaid = (BigInt(ebook.amountMinor) + BigInt(ebook.taxMinor)).toString();
    const refund = (minor: string, tax?: unknown) => api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor, reason: "Return", tax: tax as never });
    expect(await code(refund(ebookPaid, [{ reference: "ebook", minor: "1" }]))).toBe("invalid_input");
    expect(await code(refund(ebookPaid, [{ reference: "nothing", minor: ebookPaid }]))).toBe("invalid_input");
    expect(await code(refund("100", "all"))).toBe("invalid_input");

    const returned = await refund(ebookPaid, [{ reference: "ebook", minor: ebookPaid }]);
    expect(await tasks(payment.id)).toContainEqual({ kind: "tax", refund_id: returned.refund!.id, state: "pending", last_error: null });
    await collect();
    const first = (await api.getRefund(returned.refund!.id))!;
    expect(first.taxTransactionId).not.toBeNull();
    // The refund's additions are the reversal's tax, never what the Provider says it was.
    expect(first.additions).toEqual([{ kind: "tax", minor: ebook.taxMinor, label: "MWST", flags: 0, rate: "2.6", jurisdiction: "CH", collectedBy: "merchant", code: null }]);
    const reversal = (await taxes().getTransaction(first.taxTransactionId!))!;
    expect(reversal).toMatchObject({ kind: "reversal", reversesId: payment.taxTransactionId, reference: returned.refund!.id,
      payment: { paymentId: payment.id, refundId: returned.refund!.id } });
    expect(reversal.lines.map(line => [line.reference, line.amountMinor, line.taxMinor])).toEqual([["ebook", ebook.amountMinor, ebook.taxMinor]]);
    await api.refresh(payment.id);
    expect((await api.getRefund(returned.refund!.id))!.additions).toEqual(first.additions);

    // A refund that names nothing is reversed in proportion over what is left of the lines.
    const goodwill = await refund("1000");
    await collect();
    const second = (await taxes().getTransaction((await api.getRefund(goodwill.refund!.id))!.taxTransactionId!))!;
    expect(second.lines.map(line => line.reference)).toEqual(["print", "shipping"]);
    expect(second.lines.reduce((sum, line) => sum + BigInt(line.amountMinor) + BigInt(line.taxMinor), BigInt(0))).toBe(BigInt(1000));
    expect((await taxes().listTransactions({ reversesId: payment.taxTransactionId! })).map(entry => entry.id)).toEqual([reversal.id, second.id]);
  });

  it("carries a failed refund's reversal over to the refund that replaces it, recording no second one", async () => {
    const { api, payment, calculation } = await paid();
    const ebook = calculation.lines.find(line => line.reference === "ebook")!;
    const minor = (BigInt(ebook.amountMinor) + BigInt(ebook.taxMinor)).toString();
    const made = await api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor, reason: "Return", tax: [{ reference: "ebook", minor }] });
    await collect();
    const first = (await api.getRefund(made.refund!.id))!;
    remote.states.get(payment.id)!.refunds = remote.states.get(payment.id)!.refunds.map(refund => ({ ...refund, status: "failed" as const }));
    await api.refresh(payment.id);
    expect(await api.getRefund(first.id)).toMatchObject({ status: "failed", taxTransactionId: first.taxTransactionId });

    const again = await api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor, reason: "Return again", replaces: first.id });
    await collect();
    expect(await api.getRefund(again.refund!.id)).toMatchObject({ replacesId: first.id, taxTransactionId: first.taxTransactionId, additions: first.additions });
    expect((await taxes().listTransactions({ reversesId: payment.taxTransactionId! })).map(entry => entry.id)).toEqual([first.taxTransactionId]);
  });

  it("reverses a recorded refund as any other: in proportion, by lines and as all", async () => {
    const { api, payment, calculation } = await paid();
    const ebook = calculation.lines.find(line => line.reference === "ebook")!;
    const lineMinor = (BigInt(ebook.amountMinor) + BigInt(ebook.taxMinor)).toString();
    const record = (minor: string, tax?: "all" | { reference: string; minor: string }[]) => api.recordRefund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor,
      paidAt: new Date().toISOString(), note: "Bank transfer", ...(tax ? { tax } : {}) });
    const reversalOf = async (refundId: string) => (await taxes().getTransaction((await api.getRefund(refundId))!.taxTransactionId!))!;
    const byLines = await record(lineMinor, [{ reference: "ebook", minor: lineMinor }]);
    const inProportion = await record("1000");
    // `all` only for everything still captured.
    await expect(record("1000", "all")).rejects.toMatchObject({ code: "invalid_input" });
    const rest = (BigInt(payment.capturedMinor) - BigInt(lineMinor) - BigInt(1000)).toString();
    const all = await record(rest, "all");
    expect((await tasks(payment.id)).filter(task => task.refund_id !== null).map(task => task.kind)).toEqual(["tax", "tax", "tax"]);
    await collect();
    await collect();

    expect((await reversalOf(byLines.refund!.id)).total.minor).toBe(lineMinor);
    expect((await reversalOf(inProportion.refund!.id)).total.minor).toBe("1000");
    expect((await reversalOf(all.refund!.id)).total.minor).toBe(rest);
    expect((await api.getRefund(byLines.refund!.id))!.additions).not.toBeNull();
    expect((await api.get(payment.id))!.refundedMinor).toBe(payment.capturedMinor);
  });

  it("carries the failed refund's reversal over to a recorded one that makes it good", async () => {
    const { api, payment } = await paid();
    const made = await api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor: "1000", reason: "Return" });
    await collect();
    remote.states.get(payment.id)!.refunds = remote.states.get(payment.id)!.refunds.map(refund => ({ ...refund, status: "failed" as const }));
    await api.refresh(payment.id);
    const again = await api.recordRefund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor: "1000", paidAt: new Date().toISOString(), note: "Cash",
      replaces: made.refund!.id });
    await collect();
    const first = (await api.getRefund(made.refund!.id))!;
    expect(await api.getRefund(again.refund!.id)).toMatchObject({ replacesId: first.id, taxTransactionId: first.taxTransactionId, additions: first.additions,
      recorded: { note: "Cash" } });
    expect((await taxes().listTransactions({ reversesId: payment.taxTransactionId! })).map(entry => entry.id)).toEqual([first.taxTransactionId]);
  });

  it("has no reversal for a refund at the Provider on top of a recorded one of everything", async () => {
    const { api, payment } = await paid();
    const recorded = await api.recordRefund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor: payment.capturedMinor, paidAt: new Date().toISOString(), note: "Cash" });
    await collect();
    const state = remote.states.get(payment.id)!;
    state.refunds = [...state.refunds, { operationId: null, minor: "1000", status: "succeeded", binding: { reference: `re_${randomUUID()}`, data: {} }, additions: null }];
    await api.refresh(payment.id);
    await collect();
    const external = (await api.listRefunds(payment.id)).at(-1)!;
    expect(external).toMatchObject({ recorded: null, taxTransactionId: null, additions: null });
    expect((await tasks(payment.id)).find(task => task.refund_id === external.id)).toMatchObject({ kind: "tax", state: "failed", last_error: expect.any(String) });
    expect((await taxes().listTransactions({ reversesId: payment.taxTransactionId! })).map(entry => entry.id))
      .toEqual([(await api.getRefund(recorded.refund!.id))!.taxTransactionId]);
    expect((await api.get(payment.id))!.refundedMinor).toBe(payment.capturedMinor);
  });

  it("follows a chain of replacements to the reversal, past one that failed before it carried it", async () => {
    const { api, payment, calculation } = await paid();
    const ebook = calculation.lines.find(line => line.reference === "ebook")!;
    const minor = (BigInt(ebook.amountMinor) + BigInt(ebook.taxMinor)).toString();
    const comesBack = async () => {
      remote.states.get(payment.id)!.refunds = remote.states.get(payment.id)!.refunds.map(refund => ({ ...refund, status: "failed" as const }));
      await api.refresh(payment.id);
    };
    const made = await api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor, reason: "Return", tax: [{ reference: "ebook", minor }] });
    await collect();
    await comesBack();
    // The replacement comes back before the job ran: its task never linked anything.
    const again = await api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor, reason: "Return again", replaces: made.refund!.id });
    await comesBack();
    const third = await api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor, reason: "Return once more", replaces: again.refund!.id });
    await collect();

    const reversal = (await api.getRefund(made.refund!.id))!.taxTransactionId;
    expect(await api.getRefund(again.refund!.id)).toMatchObject({ status: "failed", taxTransactionId: null });
    expect(await api.getRefund(third.refund!.id)).toMatchObject({ replacesId: again.refund!.id, taxTransactionId: reversal });
    expect((await taxes().listTransactions({ reversesId: payment.taxTransactionId! })).map(entry => entry.id)).toEqual([reversal]);
  });

  describe("a refund after a failed, reversed refund", () => {
    /** A paid order with its refunds of `percent` of the total recorded and reversed; `comesBack` fails them all. */
    async function refunded(...percents: number[]) {
      const { calculation, payment } = await paid();
      const notices: PhisPaymentAccountingNotice[] = [];
      const api = new PhisPaymentEngine({ pool, scope: { siteId: site.id, siteKey: site.key, consumerAddonId: SHOP }, signal, publicBaseUrl: async () => `https://${site.key}.invalid`,
        resolveProvider: async () => remote, merchantAuthorized: async () => true, accountingNotice: async notice => { notices.push(notice); } });
      const share = (percent: number) => (BigInt(calculation.base.minor) * BigInt(percent) / BigInt(100)).toString();
      const refund = (percent: number, replaces?: string) => api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor: share(percent), reason: "Return",
        ...(replaces ? { replaces } : {}) });
      const made: string[] = [];
      for (const percent of percents) made.push((await refund(percent)).refund!.id);
      await collect();
      const comesBack = async () => {
        remote.states.get(payment.id)!.refunds = remote.states.get(payment.id)!.refunds.map(entry => ({ ...entry, status: "failed" as const }));
        await api.refresh(payment.id);
      };
      await comesBack();
      /** A refund made in the Provider's dashboard: no operation, nothing to name. */
      const dashboard = async (percent: number) => {
        const state = remote.states.get(payment.id)!;
        state.refunds = [...state.refunds, { operationId: null, minor: share(percent), status: "succeeded", binding: { reference: `re_${randomUUID()}`, data: {} }, additions: null }];
        await api.refresh(payment.id);
        await collect();
        return (await api.listRefunds(payment.id)).at(-1)!;
      };
      const reversals = async () => (await taxes().listTransactions({ reversesId: payment.taxTransactionId! })).map(entry => entry.id);
      /** A dashboard refund Core has seen, its reversal not yet collected. */
      const unrecorded = async (percent: number) => {
        const state = remote.states.get(payment.id)!;
        state.refunds = [...state.refunds, { operationId: null, minor: share(percent), status: "succeeded", binding: { reference: `re_${randomUUID()}`, data: {} }, additions: null }];
        await api.refresh(payment.id);
        return (await api.listRefunds(payment.id)).at(-1)!;
      };
      const settle = (failedId: string, byIds: string[], apply = true, acceptDifference = false) => settlePhisPaymentRefund(pool, { siteId: site.id,
        paymentId: payment.id, failedId, byIds, apply, acceptDifference });
      /** The gross money the live reversals of the sale state. */
      const reversed = async () => (await taxes().listTransactions({ reversesId: payment.taxTransactionId! })).reduce((sum, entry) => sum + BigInt(entry.total.minor), BigInt(0));
      return { api, payment, refund, made, dashboard, unrecorded, settle, reversed, share, reversals, notices, comesBack };
    }

    it("is refused through PhiS without replaces, and reverses once with it", async () => {
      const { api, payment, refund, made, reversals } = await refunded(30);
      await expect(refund(30)).rejects.toMatchObject({ code: "invalid_state", message: expect.stringContaining("replaces") });
      await expect(refund(10)).rejects.toMatchObject({ code: "invalid_state" });
      const again = await refund(30, made[0]);
      await collect();
      expect((await api.getRefund(again.refund!.id))!.taxTransactionId).toBe((await api.getRefund(made[0]!))!.taxTransactionId);
      expect(await reversals()).toHaveLength(1);
      // Made good: a plain refund is one again.
      await refund(10);
      expect((await api.get(payment.id))!.refundedMinor).not.toBe("0");
    });

    it("takes over a dashboard refund of the same amount", async () => {
      const { made, dashboard, reversals, notices, api } = await refunded(30);
      const external = await dashboard(30);
      expect(external).toMatchObject({ status: "succeeded", replacesId: made[0], idempotencyKey: null,
        taxTransactionId: (await api.getRefund(made[0]!))!.taxTransactionId });
      expect(await reversals()).toHaveLength(1);
      expect(notices).toEqual([]);
    });

    it("records a dashboard refund of another amount on its own and tells Accounting", async () => {
      const { payment, made, dashboard, reversals, notices } = await refunded(30);
      const external = await dashboard(20);
      expect(external).toMatchObject({ replacesId: null, taxTransactionId: expect.any(String) });
      expect(await reversals()).toHaveLength(2);
      expect(notices).toEqual([{ kind: "refund-unmatched", paymentId: payment.id, reference: payment.reference,
        refund: { id: external.id, amount: expect.stringMatching(/^CHF \d+\.\d\d$/) }, failed: [{ id: made[0], amount: expect.any(String) }] }]);
    });

    it("does not guess between two failed refunds of the same amount", async () => {
      const { made, dashboard, reversals, notices } = await refunded(30, 30);
      const external = await dashboard(30);
      expect(external.replacesId).toBeNull();
      expect(await reversals()).toHaveLength(3);
      expect(notices).toMatchObject([{ kind: "refund-unmatched", failed: [{ id: made[0] }, { id: made[1] }] }]);
    });

    it("settles two failed refunds of one amount by hand, and says which reversal is surplus", async () => {
      const { api, made, dashboard, settle, reversals } = await refunded(30, 30);
      const first = await dashboard(30);
      const preview = await settle(made[0]!, [first.id], false);
      expect(preview).toMatchObject({ applied: false, amountsDiffer: false, differenceMinor: "0" });
      expect(preview.byHand).toEqual([expect.stringContaining((await api.getRefund(made[0]!))!.taxTransactionId!)]);
      expect((await api.getRefund(first.id))!.replacesId).toBeNull();
      await settle(made[0]!, [first.id]);
      await expect(settle(made[0]!, [first.id])).rejects.toThrow("still to be made good");
      await expect(settle(made[1]!, [first.id])).rejects.toThrow("already");
      const second = await dashboard(30);
      // The one left of its amount is taken over by itself: no surplus.
      expect(second.replacesId).toBe(made[1]);
      expect(await reversals()).toHaveLength(3);
    });

    it("settles a smaller amount not yet reversed: the failed refund's reversal is carried over, and the excess said", async () => {
      const { api, made, unrecorded, settle, reversals, share } = await refunded(30);
      const external = await unrecorded(20);
      await expect(settle(made[0]!, [external.id])).rejects.toThrow("--accept-difference");
      const done = await settle(made[0]!, [external.id], true, true);
      expect(done).toMatchObject({ applied: true, differenceMinor: (BigInt(share(20)) - BigInt(share(30))).toString(), byHand: [expect.stringContaining("more than was returned")] });
      await collect();
      expect((await api.getRefund(external.id))!.taxTransactionId).toBe((await api.getRefund(made[0]!))!.taxTransactionId);
      expect(await reversals()).toHaveLength(1);
    });

    it("settles a refund split in two, both carrying the one reversal", async () => {
      const { made, unrecorded, settle, reversals, refund } = await refunded(30);
      const parts = [await unrecorded(10), await unrecorded(20)];
      expect(await settle(made[0]!, parts.map(part => part.id))).toMatchObject({ applied: true, amountsDiffer: false, byHand: [] });
      await collect();
      expect(await reversals()).toHaveLength(1);
      await refund(10);
    });

    it("settles a split where one part is reversed already: the other records its own, and the first reversal is the surplus", async () => {
      const { made, dashboard, unrecorded, settle, reversed, share } = await refunded(30);
      const one = await dashboard(10);
      const two = await unrecorded(20);
      expect((await settle(made[0]!, [one.id, two.id])).byHand).toEqual([expect.stringContaining("is surplus")]);
      await collect();
      // What was returned, and the failed refund's reversal once more: exactly the surplus named.
      expect(await reversed()).toBe(BigInt(share(10)) + BigInt(share(20)) + BigInt(share(30)));
    });

    it("settles a larger amount, its own reversal standing", async () => {
      const { api, made, dashboard, settle, share } = await refunded(30);
      const external = await dashboard(40);
      expect(await settle(made[0]!, [external.id], true, true)).toMatchObject({ applied: true, differenceMinor: (BigInt(share(40)) - BigInt(share(30))).toString(),
        byHand: [expect.stringContaining("is surplus")] });
      expect((await api.getRefund(external.id))!.replacesId).toBe(made[0]);
    });

    it("makes good a refund that failed before its tax task ran, in the dashboard and only once", async () => {
      const { payment } = await paid();
      const api = payments();
      const failed = (await api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor: "1000", reason: "Return" })).refund!.id;
      remote.states.get(payment.id)!.refunds = remote.states.get(payment.id)!.refunds.map(entry => ({ ...entry, status: "failed" as const }));
      await api.refresh(payment.id);
      await expect(api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor: "500", reason: "Other" })).rejects.toMatchObject({ code: "invalid_state" });
      const state = remote.states.get(payment.id)!;
      state.refunds = [...state.refunds, { operationId: null, minor: "1000", status: "succeeded", binding: { reference: `re_${randomUUID()}`, data: {} }, additions: null }];
      await api.refresh(payment.id);
      await collect();
      const external = (await api.listRefunds(payment.id)).at(-1)!;
      expect(external).toMatchObject({ replacesId: failed, taxTransactionId: expect.any(String) });
      expect((await api.getRefund(failed))!.taxTransactionId).toBeNull();
      expect((await taxes().listTransactions({ reversesId: payment.taxTransactionId! })).map(entry => entry.id)).toEqual([external.taxTransactionId]);
    });
  });

  it("records through a tax service whose answer was lost, by asking it again", async () => {
    service.loseNext = true;
    const calculation = await calculate({ profileKey: "service" });
    const api = payments();
    const created = await api.create(create(calculation));
    remote.customerPays(created.payment.id);
    await api.refresh(created.payment.id);
    await collect();
    // Not known yet: asked again, nothing failed.
    expect((await tasks(created.payment.id))[0]).toMatchObject({ kind: "tax", state: "pending" });
    expect((await api.get(created.payment.id))!.taxTransactionId).toBeNull();
    await pool.query("UPDATE phis.payment_record_tasks SET next_attempt_at = NOW() WHERE payment_id = $1", [created.payment.id]);
    await collect();
    const payment = (await api.get(created.payment.id))!;
    expect(payment.taxTransactionId).not.toBeNull();
    expect((await taxes().getTransaction(payment.taxTransactionId!))).toMatchObject({ providerKey: `${SERVICE}/tax`, mode: "test",
      payment: { paymentId: created.payment.id, refundId: null }, evidence: { instrumentCountry: "CH" } });
    expect(service.recorded.size).toBe(1);
  });

  it("issues a merchant's invoice only with the recorded tax it prints, and a credit note with its reversal", async () => {
    const { api, payment, calculation } = await paid({ basis: "final" });
    const actor: PhisBillingActor = { siteId: site.id, addonId: SHOP, actorUserId: null, billingStaff: async () => false, listeners: () => [] };
    const rules = { declaredKinds: ["invoice", "credit-note"] as const, mayIssueFor: () => false, payRoutes: [] };
    const taxes8 = calculation.additions.map(addition => ({ rate: addition.rate!, jurisdiction: addition.jurisdiction, base: { currency: "CHF", minor: "0" },
      tax: { currency: "CHF", minor: addition.minor } }));
    const content = (entries: typeof taxes8, total: string) => {
      const tax = entries.reduce((sum, entry) => sum + BigInt(entry.tax.minor), BigInt(0));
      return billingContent({ lines: [{ description: "Order", quantity: "1", unit: null, unitMinor: total, lineMinor: total, taxRate: null, taxCategory: "general", servicePeriod: null }],
        totals: { net: { currency: "CHF", minor: (BigInt(total) - tax).toString() }, taxes: entries, total: { currency: "CHF", minor: total } } }) as PhisBillingDocumentIssueInput["content"];
    };
    const issue = (overrides: Partial<PhisBillingDocumentIssueInput>) => issuePhisBillingDocument(actor, { kind: "invoice", series: "invoice", idempotencyKey: randomUUID(),
      label: "Order", subject: null, reference: calculation.reference, issuer: { kind: "merchant", name: "Phisys AG", taxId: calculation.seller.taxId },
      content: content(taxes8, calculation.total.minor), file: "follows", payment: { paymentId: payment.id, refundId: null }, ...overrides }, { ...rules, declaredKinds: [...rules.declaredKinds] });

    expect(await code(issue({}))).toBe("invalid_input");
    const wrong = taxes8.map((entry, index) => index === 0 ? { ...entry, tax: { currency: "CHF", minor: (BigInt(entry.tax.minor) + BigInt(1)).toString() } } : entry);
    expect(await code(issue({ taxTransactionId: payment.taxTransactionId, content: content(wrong, calculation.total.minor) }))).toBe("invalid_input");
    const invoice = await issue({ taxTransactionId: payment.taxTransactionId, content: content(taxes8.map(entry => ({ ...entry, rate: `${entry.rate}0` })), calculation.total.minor) });
    expect(invoice.taxTransactionId).toBe(payment.taxTransactionId);

    const everything = await api.refund({ paymentId: payment.id, idempotencyKey: randomUUID(), minor: calculation.total.minor, reason: "Return", tax: "all" });
    await collect();
    const reversal = (await taxes().getTransaction((await api.getRefund(everything.refund!.id))!.taxTransactionId!))!;
    const credited = await issue({ kind: "credit-note", correctsId: invoice.id, taxTransactionId: reversal.id, payment: { paymentId: payment.id, refundId: everything.refund!.id },
      content: content(reversal.additions.map(addition => ({ rate: addition.rate!, jurisdiction: addition.jurisdiction, base: { currency: "CHF", minor: "0" },
        tax: { currency: "CHF", minor: addition.minor } })), calculation.total.minor) });
    expect(credited.taxTransactionId).toBe(reversal.id);
    // A credit note does not print the sale, and an invoice does not print a reversal.
    expect(await code(issue({ kind: "credit-note", correctsId: invoice.id, taxTransactionId: payment.taxTransactionId, payment: null }))).toBe("invalid_input");
  });

  describe("subscriptions", () => {
    const PLAN = item("plan", "2700", "general");
    const recurring = (country = "CH", category: PhisPaymentLineItem["taxCategory"] = "general") => ({ amount: { currency: "CHF", minor: "2700" }, description: "Plan, monthly",
      pricing: { basis: "final", tax: "stated", lineItems: [{ ...PLAN, taxCategory: category }], shipping: null, discounts: [], promotionCodes: "none", customer: customer(country),
        taxes: { profileKey: "rates", calculationId: null, businessTaxIds: "charge" } } as PhisPaymentPricing });
    async function running() {
      const first = await calculate({ basis: "final", lineItems: [PLAN], shipping: null, discounts: [] });
      const api = payments();
      const agreement = { profileKey: "sandbox", reference: `sub-${randomUUID()}`, idempotencyKey: randomUUID(), payerReference: `payer-${randomUUID()}`,
        interval: { unit: "month" as const, count: 1 }, recurring: recurring(), first: { amount: first.base, description: "Plan, first month",
          pricing: { ...stated(first), lineItems: [PLAN], shipping: null, discounts: [] } as PhisPaymentPricing },
        collection: { mode: "automatic" as const, dunning: { retryAfterDays: [3], unavailableDays: 14 } }, graceDays: 10, methodKey: "card", checkoutKind: "redirect" as const, returnPath: "/return" };
      // Recurring terms leave every period's calculation to Core.
      expect(await code(api.createSubscription({ ...agreement, recurring: { ...recurring(), pricing: { ...recurring().pricing, taxes: { profileKey: "rates", calculationId: first.id,
        businessTaxIds: "charge" } } as PhisPaymentPricing } }))).toBe("invalid_input");
      const created = await api.createSubscription(agreement);
      remote.customerPays(created.payment!.payment.id);
      await api.refresh(created.payment!.payment.id);
      return { api, id: created.subscription.id, subscription: (await api.getSubscription(created.subscription.id))! };
    }
    it("opens a subscription, a plan change and a set-up on the Provider's UI, and refuses a plan of a Module the Site does not run", async () => {
      const moduleId = `${providerBinding.addonId}/modules/ui`;
      const plan = { kind: "provider-ui" as const, moduleId, adapterKey: "embedded", parameters: { publishableKey: "pk_test_1", clientSecret: "cs_1" }, expiresAt: null };
      remote.uiPlan = plan; activeModules = [moduleId];
      try {
        const first = await calculate({ basis: "final", lineItems: [PLAN], shipping: null, discounts: [] });
        const api = payments();
        const agreement = { profileKey: "sandbox", reference: `sub-${randomUUID()}`, idempotencyKey: randomUUID(), payerReference: `payer-${randomUUID()}`,
          interval: { unit: "month" as const, count: 1 }, recurring: recurring(), first: { amount: first.base, description: "Plan, first month",
            pricing: { ...stated(first), lineItems: [PLAN], shipping: null, discounts: [] } as PhisPaymentPricing },
          collection: { mode: "automatic" as const, dunning: { retryAfterDays: [3], unavailableDays: 14 } }, graceDays: 10, methodKey: "card", checkoutKind: "provider-ui" as const, returnPath: "/return" };
        const created = await api.createSubscription(agreement);
        expect(created.payment!.payment.checkout).toEqual(plan);
        // The plan change's payment is a payment with the same rule.
        remote.customerPays(created.payment!.payment.id); await api.refresh(created.payment!.payment.id);
        const upgrade = { ...recurring(), amount: { currency: "CHF", minor: "5400" }, pricing: { ...recurring().pricing, lineItems: [{ ...PLAN, unitMinor: "5400" }] } as PhisPaymentPricing };
        const quoted = await api.previewSubscriptionChange({ subscriptionId: created.subscription.id, recurring: upgrade, timing: "now" });
        const made = await api.changeSubscription({ subscriptionId: created.subscription.id, reference: "up", idempotencyKey: randomUUID(), recurring: upgrade, timing: "now",
          expectedDue: quoted.due, checkout: { methodKey: "card", checkoutKind: "provider-ui", returnPath: "/return" } });
        expect(made.payment!.payment.checkout).toEqual(plan);
        // A set-up alone: stored on the method's setup record, answered, and replayed while pending.
        const setup = { profileKey: "sandbox", idempotencyKey: randomUUID(), payerReference: `payer-${randomUUID()}`, amount: { currency: "CHF", minor: "100" }, methodKey: "card",
          checkoutKind: "provider-ui" as const, returnPath: "/return" };
        const opened = await api.setupMethod(setup);
        expect(opened.checkout).toEqual(plan);
        expect((await api.setupMethod(setup)).checkout).toEqual(plan);
        // The kind the consumer asked for reaches the Provider (the replay never does).
        expect(remote.setupKinds).toEqual(["provider-ui"]);
        // The Module is not running: no plan is stored, the set-up fails and a payment stays without a page.
        activeModules = [];
        await expect(api.setupMethod({ ...setup, idempotencyKey: randomUUID(), payerReference: `payer-${randomUUID()}` })).rejects.toMatchObject({ code: "provider_unavailable" });
        const again = await calculate({ basis: "final", lineItems: [PLAN], shipping: null, discounts: [] });
        const refused = await api.createSubscription({ ...agreement, reference: `sub-${randomUUID()}`, idempotencyKey: randomUUID(), payerReference: `payer-${randomUUID()}`,
          first: { amount: again.base, description: "Plan, first month", pricing: { ...stated(again), lineItems: [PLAN], shipping: null, discounts: [] } as PhisPaymentPricing } });
        expect(refused.payment!.payment.checkout).toBeNull();
        // A redirect asked for must answer a redirect, a plan asked for must answer a plan.
        activeModules = [moduleId];
        await expect(api.setupMethod({ ...setup, idempotencyKey: randomUUID(), payerReference: `payer-${randomUUID()}`, checkoutKind: "redirect" })).rejects.toMatchObject({ code: "provider_unavailable" });
      } finally { remote.uiPlan = null; activeModules = []; }
    });
    const read = async (api: PhisPaymentEngine, id: string) => (await api.getSubscription(id)) as PhisPaymentSubscription;

    it("calculates each period at its start before the stored method is charged, and records it at capture", async () => {
      const { api, id, subscription } = await running();
      expect(subscription.status).toBe("active");
      const count = remote.commands.length;
      await api.advanceSubscription(id, new Date(Date.parse(subscription.period!.endsAt) + 1000));
      const charge = remote.commands.slice(count).find(command => command.action === "charge") as Extract<PhisPaymentProviderCommand, { action: "charge" }>;
      expect(charge.statedTaxes).toEqual([{ kind: "tax", minor: "202", label: "MWST", flags: PhisPaymentAdditionFlag.Inclusive, rate: "8.1", jurisdiction: "CH",
        collectedBy: "merchant", code: null }]);
      const [latest] = await api.listSubscriptionPeriods(id);
      const payment = (await api.get(latest!.paymentIds[0]!))!;
      expect(payment).toMatchObject({ status: "captured", initiator: "schedule" });
      expect(payment.pricing.tax === "stated" && payment.pricing.taxes.calculationId).toBeTruthy();
      const calculation = (await taxes().getCalculation((payment.pricing as Extract<PhisPaymentPricing, { tax: "stated" }>).taxes.calculationId!))!;
      expect(calculation.taxDate).toBe(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" }).format(new Date(subscription.period!.endsAt)));
      await collect();
      expect((await api.get(payment.id))!.taxTransactionId).not.toBeNull();
    });

    it("charges a reverse-charged period under final at its calculation's base, stating the reduction itself", async () => {
      const { api, id, subscription } = await running();
      const business = { ...customer("AT"), taxIds: [{ type: "eu_vat", value: "ATU13585627" }] } as PhisPaymentCustomerDetails;
      await api.changeSubscriptionPrice({ subscriptionId: id, recurring: { amount: { currency: "CHF", minor: "2700" }, description: "Plan, monthly",
        pricing: { basis: "final", tax: "stated", lineItems: [{ ...PLAN, taxCategory: "digital-service" }], shipping: null, discounts: [], promotionCodes: "none", customer: business,
          taxes: { profileKey: "rates", calculationId: null, businessTaxIds: "reverse-charge" } } as PhisPaymentPricing } });
      const count = remote.commands.length;
      await api.advanceSubscription(id, new Date(Date.parse(subscription.period!.endsAt) + 1000));
      const charge = remote.commands.slice(count).find(command => command.action === "charge") as Extract<PhisPaymentProviderCommand, { action: "charge" }>;
      expect(charge).toBeDefined();
      expect((await read(api, id)).flags & PhisPaymentSubscriptionFlag.TaxRefused).toBe(0);
      const [latest] = await api.listSubscriptionPeriods(id);
      const payment = (await api.get(latest!.paymentIds[0]!))!;
      // 2700 less 20/120 of it, the reduction stated as the reserved discount; the period keeps what its terms say.
      expect(payment.amount).toEqual({ currency: "CHF", minor: "2250" });
      expect(payment.pricing).toMatchObject({ discounts: [{ reference: "reverse-charge", label: "Reverse charge", minor: "450" }] });
      expect(latest!.amount).toEqual({ currency: "CHF", minor: "2700" });
    });

    it("quotes a change's tax as the change would be made: under final contained in the due, nothing at the period end", async () => {
      const { api, id } = await running();
      const atEnd = await api.previewSubscriptionChange({ subscriptionId: id, recurring: recurring(), timing: "period-end" });
      expect(atEnd).toMatchObject({ tax: { currency: "CHF", minor: "0" }, additions: [] });
      const upgrade = { ...recurring(), amount: { currency: "CHF", minor: "5400" },
        pricing: { ...recurring().pricing, lineItems: [{ ...PLAN, unitMinor: "5400" }] } as PhisPaymentPricing };
      const now = await api.previewSubscriptionChange({ subscriptionId: id, recurring: upgrade, timing: "now" });
      expect(BigInt(now.due.minor)).toBeGreaterThan(BigInt(0));
      expect(now.additions).toHaveLength(1);
      expect(now.additions![0]).toMatchObject({ kind: "tax", rate: "8.1", jurisdiction: "CH", flags: PhisPaymentAdditionFlag.Inclusive });
      expect(now.tax).toEqual({ currency: "CHF", minor: now.additions![0]!.minor });
      // 8.1 % contained in the due, half up.
      expect(now.tax!.minor).toBe(((BigInt(now.due.minor) * BigInt(81) + BigInt(540)) / BigInt(1081)).toString());
      // The change made at that price charges what was quoted.
      const made = await api.changeSubscription({ subscriptionId: id, reference: "up", idempotencyKey: randomUUID(), recurring: upgrade, timing: "now", expectedDue: now.due,
        checkout: { methodKey: "card", checkoutKind: "redirect", returnPath: "/return" } });
      expect(made.payment!.payment.amount).toEqual(now.due);
    });

    it("quotes no tax under a tax service's profile, asking it nothing, and calculates it when the change is made", async () => {
      const { api, id } = await running();
      const onService = (minor: string) => ({ ...recurring(), amount: { currency: "CHF", minor },
        pricing: { ...recurring().pricing, lineItems: [{ ...PLAN, unitMinor: minor }], taxes: { profileKey: "service", calculationId: null, businessTaxIds: "charge" } } as PhisPaymentPricing });
      await api.changeSubscriptionPrice({ subscriptionId: id, recurring: onService("2700") });
      const asked = vi.spyOn(service, "calculate");
      try {
        const now = await api.previewSubscriptionChange({ subscriptionId: id, recurring: onService("5400"), timing: "now" });
        expect(now).toMatchObject({ tax: null, additions: null });
        expect(BigInt(now.due.minor)).toBeGreaterThan(BigInt(0));
        expect(await api.previewSubscriptionChange({ subscriptionId: id, recurring: onService("1000"), timing: "period-end" })).toMatchObject({ tax: null, additions: null });
        expect(asked).not.toHaveBeenCalled();
        // Made, the change's due is calculated by the service and charged with it.
        const made = await api.changeSubscription({ subscriptionId: id, reference: "svc", idempotencyKey: randomUUID(), recurring: onService("5400"), timing: "now",
          expectedDue: now.due, checkout: { methodKey: "card", checkoutKind: "redirect", returnPath: "/return" } });
        expect(asked).toHaveBeenCalledTimes(1);
        const pricing = made.payment!.payment.pricing as Extract<PhisPaymentPricing, { tax: "stated" }>;
        expect(pricing.taxes).toMatchObject({ profileKey: "service" });
        expect(pricing.taxes.calculationId).not.toBeNull();
      } finally {
        asked.mockRestore();
      }
    });

    it("holds the period with TaxRefused where no rate applies, until the terms change, and charges it then", async () => {
      const { api, id, subscription } = await running();
      // The customer moved where the table has no row for what is sold.
      await api.changeSubscriptionPrice({ subscriptionId: id, recurring: recurring("US", "service") });
      const due = new Date(Date.parse(subscription.period!.endsAt) + 1000);
      const count = remote.commands.length;
      await api.advanceSubscription(id, due);
      const held = await read(api, id);
      expect(held.flags & PhisPaymentSubscriptionFlag.TaxRefused).toBe(PhisPaymentSubscriptionFlag.TaxRefused);
      expect(held.status).toBe("past_due");
      expect(remote.commands.slice(count).some(command => command.action === "charge")).toBe(false);
      // Nothing is charged while it is held, however often the schedule looks.
      await api.advanceSubscription(id, new Date(due.getTime() + 4 * DAY));
      expect(remote.commands.slice(count).some(command => command.action === "charge")).toBe(false);
      expect((await read(api, id)).status).toBe("past_due");

      // The terms change back: the flag is lifted and the open period charged at the next run.
      await api.changeSubscriptionPrice({ subscriptionId: id, recurring: recurring() });
      const lifted = await read(api, id);
      expect(lifted.flags & PhisPaymentSubscriptionFlag.TaxRefused).toBe(0);
      await api.advanceSubscription(id, new Date(due.getTime() + 5 * DAY));
      expect(remote.commands.slice(count).filter(command => command.action === "charge")).toHaveLength(1);
      expect((await read(api, id)).status).toBe("active");
    });

    it("ends a held period unpaid when its grace ends", async () => {
      const { api, id, subscription } = await running();
      await api.changeSubscriptionPrice({ subscriptionId: id, recurring: recurring("US", "service") });
      const due = new Date(Date.parse(subscription.period!.endsAt) + 1000);
      await api.advanceSubscription(id, due);
      await api.advanceSubscription(id, new Date(due.getTime() + 11 * DAY));
      expect((await read(api, id)).status).toBe("canceled");
    });
  });
});
