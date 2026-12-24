import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PhisPaymentLineItem } from "@phis/contracts/payments";
import {
  PHIS_TAX_RATES_PROVIDER_KEY, PhisTaxRateFlag, type PhisTaxCalculateInput, type PhisTaxProviderExecution, type PhisTaxProviderV1, type PhisTaxRateSourceV1,
} from "@phis/contracts/taxes";
import { PhisTaxEngine } from "@/lib/taxes/engine";
import {
  addPhisTaxRegistrations, confirmPhisTaxRateChange, endPhisTaxRegistrationOf, proposePhisTaxRateChange, recordPhisTaxRatesFeatures, rejectPhisTaxRateChange,
} from "@/lib/taxes/rate-table";
import { syncPhisTaxRates } from "@/lib/taxes/rate-sync";
import { buildPhisTaxReport } from "@/lib/taxes/report";
import { PhisTaxError } from "@/lib/taxes/validation";
import type { PhisBillingDocumentIssueInput } from "@phis/contracts/billing";
import { createPhisBillingSeries, issuePhisBillingDocument, type PhisBillingActor } from "@/lib/billing/documents";
import { PhisBillingError } from "@/lib/billing/validation";
import { billingContent } from "../../test/billing-fixtures";
import { allowPhisBillingSource } from "./billing.mts";
import {
  insertPhisTaxRateSource, listPhisTaxRateChanges, listPhisTaxRates, readPhisTaxProfile, recordPhisTaxProfileFeatures, setPhisTaxProfileState, writePhisTaxGrant,
  writePhisTaxProfile,
} from "./taxes.mts";
import { listPhisTaxAnswers, listPhisTaxJournal, readPhisTaxOperation, sumPhisTaxReport, findPhisTaxOperation, prunePhisTaxLedger } from "./tax-ledger.mts";
import { closePhiTestPool, createPhiTestSite, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";

const SHOP = "@pgtest/tax-shop";
const STRANGER = "@pgtest/tax-stranger";
const SERVICE = "@pgtest/tax-service";
const SOURCE = "@pgtest/tax-source";
const ADDONS = [SHOP, STRANGER, SERVICE, SOURCE];

const item = (reference: string, unitMinor: string, taxCategory: PhisPaymentLineItem["taxCategory"] = "general", quantity = 1): PhisPaymentLineItem =>
  ({ reference, description: reference, quantity, unitMinor, taxCategory, providerTaxCodes: null, product: null, payee: null });
const customer = (country: string, taxIds: { type: string; value: string }[] = []) =>
  ({ country, postalCode: null, region: null, addressSource: "billing" as const, taxIds, name: null, line1: null, line2: null, city: null });
const sale = (overrides: Partial<PhisTaxCalculateInput> = {}): PhisTaxCalculateInput => ({
  profileKey: "rates", reference: `order-${randomUUID()}`, currency: "CHF", basis: "final", taxDate: "2026-06-01", customer: customer("CH"), businessTaxIds: "charge",
  lineItems: [item("print", "5000", "general", 2), item("ebook", "3000", "reduced-goods")], shipping: { minor: "1000", taxCategory: "shipping" },
  discounts: [{ reference: "ten", label: "Ten percent", minor: "1400" }], evidence: { ipCountry: "CH" }, ...overrides,
});
const code = async (work: Promise<unknown>) => {
  try { await work; } catch (error) { return error instanceof PhisTaxError || error instanceof PhisBillingError ? error.code : String(error); }
  return "accepted";
};
const operator = { kind: "operator" as const };

/** A tax service that answers 8 % on every line, recordable for nearly two hours; its first record answer is lost, the recovery finds it. */
class FakeService implements PhisTaxProviderV1 {
  recorded = new Map<string, string>();
  loseNext = true;
  /** How often it was asked to calculate: each call is billed. */
  calculations = 0;
  async probe(): ReturnType<PhisTaxProviderV1["probe"]> { throw new Error("not used"); }
  async calculate(input: Parameters<PhisTaxProviderV1["calculate"]>[0]) {
    this.calculations += 1;
    return { outcome: "calculated" as const, binding: { reference: `calc_${randomUUID()}`, data: {} }, expiresAt: new Date(Date.now() + 7_000_000).toISOString(),
      lines: input.lines.map(line => ({ reference: line.reference, taxCategory: line.taxCategory, amountMinor: line.amountMinor,
        taxMinor: String(Math.round(Number(line.amountMinor) * 8 / 108)), rate: "8", jurisdiction: "CH", taxability: "taxable" as const })) };
  }
  async record(command: Parameters<PhisTaxProviderV1["record"]>[0]): Promise<PhisTaxProviderExecution> {
    this.recorded.set(command.providerIdempotencyKey, `tx_${command.transactionId}`);
    if (this.loseNext) { this.loseNext = false; throw new Error("connection reset"); }
    return { outcome: "applied", binding: { reference: this.recorded.get(command.providerIdempotencyKey)!, data: {} } };
  }
  async reverse(command: Parameters<PhisTaxProviderV1["reverse"]>[0]): Promise<PhisTaxProviderExecution> {
    return { outcome: "applied", binding: { reference: `rev_${command.transactionId}`, data: { mode: command.mode } } };
  }
  submitted: string[] = [];
  async recover(input: Parameters<PhisTaxProviderV1["recover"]>[0]): Promise<PhisTaxProviderExecution> {
    this.submitted.push(input.submittedAt);
    const found = this.recorded.get(input.command.providerIdempotencyKey);
    return found ? { outcome: "applied", binding: { reference: found, data: {} } } : { outcome: "unknown" };
  }
}

describe("taxes:v1 on Core's rates engine and a tax service", () => {
  let site: PhiTestSite;
  let shared: Pool;
  const service = new FakeService();
  const engine = (consumerAddonId = SHOP, unauthenticated = false) => new PhisTaxEngine({
    pool: shared, scope: { siteId: site.id, siteKey: site.key, consumerAddonId }, signal: new AbortController().signal,
    resolveProvider: async () => service, merchantAuthorized: async () => true, unauthenticated,
  });

  beforeAll(async () => {
    const pool = await requirePhiTestDatabase();
    shared = pool;
    site = await createPhiTestSite("taxes");
    await pool.query("UPDATE phis.sites SET time_zone = 'Europe/Zurich' WHERE id = $1", [site.id]);
    for (const addon of ADDONS) await pool.query(`INSERT INTO phis.server_addons (addon_id, package_name, package_version, server_abi, manifest_digest, release_build_id)
      VALUES ($1, $1, '0.1.0', '^1', repeat('0', 64), 'pgtest') ON CONFLICT (addon_id) DO NOTHING`, [addon]);

    const rates = await writePhisTaxProfile(pool, site.id, null, { key: "rates", providerKey: PHIS_TAX_RATES_PROVIDER_KEY, mode: "live", homeCountry: "CH", credentialReferences: {} }, false);
    await recordPhisTaxRatesFeatures(pool, rates);
    await addPhisTaxRegistrations(pool, site.id, "rates", { jurisdictions: ["CH"], kind: "domestic", taxId: "CHE-123.456.788 MWST", activeFrom: "2024-01-01", expiresAt: null });
    const rows = [
      { country: "CH", region: null, category: "*", taxability: "taxable", rate: "8.1", jurisdiction: "CH", label: "MWST", flags: 0 },
      { country: "CH", region: null, category: "reduced-goods", taxability: "taxable", rate: "2.6", jurisdiction: "CH", label: "MWST", flags: PhisTaxRateFlag.Sourced },
      { country: "*", region: null, category: "general", taxability: "zero-rated", rate: "0", jurisdiction: "CH", label: "Export", flags: 0 },
      { country: "DE", region: null, category: "*", taxability: "outside-scope", rate: "0", jurisdiction: "DE", label: "-", flags: 0 },
    ];
    for (const row of rows) {
      const change = await proposePhisTaxRateChange(pool, site.id, "rates", { kind: "open", row, validFrom: "2024-01-01" }, operator);
      await confirmPhisTaxRateChange(pool, site.id, change.id, operator);
    }
    await setPhisTaxProfileState(pool, (await readPhisTaxProfile(pool, site.id, "rates"))!, "enabled");
    await writePhisTaxGrant(pool, site.id, "rates", { consumerAddonId: SHOP, operations: ["calculate", "record", "reverse", "read"], merchantActions: {} });

    const remote = await writePhisTaxProfile(pool, site.id, SERVICE, { key: "service", providerKey: `${SERVICE}/tax`, mode: "test", homeCountry: "CH", credentialReferences: {} }, false);
    await recordPhisTaxProfileFeatures(pool, remote, "acct_1", { bases: ["final", "net"], categories: ["general", "reduced-goods", "shipping"], businessTaxIds: ["charge"],
      registrations: [], location: [{ country: "*", requires: [] }], calculationSeconds: 7200, maxPartialReversals: 1, flags: 0 });
    await setPhisTaxProfileState(pool, (await readPhisTaxProfile(pool, site.id, "service"))!, "enabled");
    await writePhisTaxGrant(pool, site.id, "service", { consumerAddonId: SHOP, operations: ["calculate", "record", "reverse", "read"], merchantActions: {} });
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    if (site) {
      // Fixture-only teardown; the product keeps its ledger.
      await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1 AND corrects_id IS NOT NULL", [site.id]);
      await pool.query("DELETE FROM phis.billing_documents WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.tax_transaction_lines WHERE transaction_id IN (SELECT id FROM phis.tax_transactions WHERE site_id = $1)", [site.id]);
      await pool.query("DELETE FROM phis.tax_operations WHERE site_id = $1", [site.id]);
      await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1 AND kind = 'reinstatement'", [site.id]);
      await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1 AND kind = 'reversal'", [site.id]);
      await pool.query("DELETE FROM phis.tax_transactions WHERE site_id = $1", [site.id]);
      for (const table of ["tax_calculations", "tax_id_checks", "tax_rate_changes", "tax_rates", "tax_registrations", "tax_rate_sources", "tax_rate_sync", "tax_profile_grants", "tax_profiles"]) {
        await pool.query(`DELETE FROM phis.${table} WHERE site_id = $1`, [site.id]);
      }
    }
    for (const addon of ADDONS) await pool.query("DELETE FROM phis.server_addons WHERE addon_id = $1", [addon]);
    await dropPhiTestSites(); await closePhiTestPool();
  });

  it("names only granted profiles, and nothing to a stranger or an unverified hook", async () => {
    expect((await engine().listTaxProfiles()).map(profile => [profile.profileKey, profile.providerAddonId, profile.state]))
      .toEqual([["rates", "@phis/server", "enabled"], ["service", SERVICE, "enabled"]]);
    expect(await engine(STRANGER).listTaxProfiles()).toEqual([]);
    expect(await code(engine(STRANGER).calculate(sale()))).toBe("not_found");
    expect(await code(engine(SHOP, true).calculate(sale()))).toBe("forbidden");
    expect(await code(engine(SHOP, true).listTaxProfiles())).toBe("forbidden");
    const features = await engine().taxProfileFeatures({ profileKey: "rates" });
    expect(features?.features.registrations).toEqual([{ jurisdiction: "CH", kind: "domestic", activeFrom: "2024-01-01", expiresAt: null }]);
    expect(features?.features.businessTaxIds).toEqual(["charge"]);
  });

  it("calculates per jurisdiction and rate, answers the same input again without a new calculation, and refuses where no row applies", async () => {
    const input = sale();
    const calculation = await engine().calculate(input);
    // 2 x 5000 + 3000 + shipping 1000, less 1400 spread: 9000 and 900 at 8.1 %, 2700 at 2.6 %.
    expect(calculation.lines.map(line => [line.reference, line.amountMinor, line.taxMinor, line.rate])).toEqual([
      ["print", "9000", "675", "8.1"], ["ebook", "2700", "68", "2.6"], ["shipping", "900", "67", "8.1"]]);
    expect(calculation.additions.map(addition => [addition.jurisdiction, addition.rate, addition.minor, addition.label])).toEqual([["CH", "8.1", "742", "MWST"], ["CH", "2.6", "68", "MWST"]]);
    expect([calculation.base.minor, calculation.tax.minor, calculation.total.minor]).toEqual(["12600", "810", "12600"]);
    expect(calculation.seller).toEqual({ country: "CH", taxId: "CHE-123.456.788 MWST" });
    expect((await engine().calculate(input)).id).toBe(calculation.id);
    expect(await engine().getCalculation(calculation.id)).toEqual(calculation);
    expect(await engine(STRANGER).getCalculation(calculation.id)).toBeNull();

    const export_ = await engine().calculate(sale({ customer: customer("US"), lineItems: [item("print", "5000")], shipping: null, discounts: [] }));
    expect(export_.lines[0]).toMatchObject({ taxability: "zero-rated", taxMinor: "0", jurisdiction: "CH" });
    expect(await code(engine().calculate(sale({ customer: customer("US") })))).toBe("no_rate");
    expect(await code(engine().calculate(sale({ businessTaxIds: "reverse-charge" })))).toBe("business_tax_ids_unsupported");
    expect(await code(engine().calculate(sale({ lineItems: [item("shipping", "100")] })))).toBe("invalid_input");
  });

  it("answers coverage per country and category from the table", async () => {
    const coverage = await engine().coverage({ profileKey: "rates", countries: ["CH", "FR"], categories: ["general", "digital-goods"], date: "2026-06-01" });
    expect(coverage.map(entry => [entry.country, entry.category, entry.row?.rate ?? null, entry.row?.taxability ?? null])).toEqual([
      ["CH", "general", "8.1", "taxable"], ["CH", "digital-goods", "8.1", "taxable"], ["FR", "general", "0", "zero-rated"], ["FR", "digital-goods", null, null]]);
    expect(await code(engine().coverage({ profileKey: "service", countries: ["CH"], categories: ["general"] }))).toBe("invalid_state");
  });

  it("records once, answers the same key again, refuses another key, and reverses by line up to exactly what was recorded", async () => {
    const calculation = await engine().calculate(sale());
    const recorded = await engine().record({ calculationId: calculation.id, idempotencyKey: "rec-1", postedAt: "2026-06-02T08:00:00Z" });
    expect(recorded).toMatchObject({ kind: "sale", mode: "live", calculationId: calculation.id, tax: { minor: "810" }, evidence: { ipCountry: "CH", instrumentCountry: null } });
    expect((await engine().record({ calculationId: calculation.id, idempotencyKey: "rec-1", postedAt: "2026-06-02T08:00:00Z" })).id).toBe(recorded.id);
    expect(await code(engine().record({ calculationId: calculation.id, idempotencyKey: "rec-1", postedAt: null }))).toBe("idempotency_conflict");
    expect(await code(engine().record({ calculationId: calculation.id, idempotencyKey: "rec-2" }))).toBe("already_recorded");
    expect(await code(engine().record({ calculationId: (await engine().calculate(sale())).id, idempotencyKey: "rec-early", postedAt: "2026-05-30T08:00:00Z" }))).toBe("invalid_input");

    const first = await engine().reverse({ transactionId: recorded.id, idempotencyKey: "rev-1", reference: "credit-1", lines: [{ reference: "print", minor: "4500" }] });
    expect(first).toMatchObject({ kind: "reversal", reversesId: recorded.id, reference: "credit-1" });
    expect(first.lines).toEqual([{ reference: "print", taxCategory: "general", amountMinor: "4500", taxMinor: "338", rate: "8.1", jurisdiction: "CH", taxability: "taxable" }]);
    expect((await engine().reverse({ transactionId: recorded.id, idempotencyKey: "rev-1", reference: "credit-1", lines: [{ reference: "print", minor: "4500" }] })).id).toBe(first.id);
    expect(await code(engine().reverse({ transactionId: recorded.id, idempotencyKey: "rev-2", reference: "credit-2", lines: [{ reference: "print", minor: "4501" }] }))).toBe("reversal_exceeds");
    const rest = await engine().reverse({ transactionId: recorded.id, idempotencyKey: "rev-3", reference: "credit-3", lines: "all" });
    expect(rest.lines.map(line => [line.reference, line.amountMinor, line.taxMinor])).toEqual([["print", "4500", "337"], ["ebook", "2700", "68"], ["shipping", "900", "67"]]);
    expect(await code(engine().reverse({ transactionId: recorded.id, idempotencyKey: "rev-4", reference: "credit-4", lines: "all" }))).toBe("reversal_exceeds");
    expect(await code(engine().reverse({ transactionId: first.id, idempotencyKey: "rev-5", reference: "credit-5", lines: "all" }))).toBe("invalid_state");
    expect((await engine().listTransactions({ reversesId: recorded.id })).map(entry => entry.id)).toEqual([first.id, rest.id]);
    expect((await engine().listTransactions({ reference: calculation.reference })).map(entry => entry.id)).toEqual([recorded.id]);
    expect(await engine(STRANGER).getTransaction(recorded.id)).toBeNull();
    expect(await code(engine().listTransactions({}))).toBe("invalid_input");
  });

  it("checks a tax id at the format level and keeps the check", async () => {
    const check = await engine().validateTaxId({ type: "ch_vat", value: "CHE-123.456.788 MWST", country: "CH", level: "registry" });
    expect(check).toMatchObject({ type: "ch_vat", value: "CHE123456788", country: "CH", level: "format", result: "valid", registry: null });
    expect((await engine().validateTaxId({ type: "ch_vat", value: "CHE123456788", country: "CH", level: "registry" })).checkedAt).toBe(check.checkedAt);
    expect(await code(engine(STRANGER).validateTaxId({ type: "eu_vat", value: "DE136695976", country: "DE", level: "format" }))).toBe("forbidden");
    expect(await code(engine().validateTaxId({ type: "us_ein" as never, value: "1", country: "US", level: "format" }))).toBe("invalid_input");
  });

  it("settles a tax service's lost answer by the same request, and limits its partial reversals", async () => {
    const pool = await requirePhiTestDatabase();
    const calculation = await engine().calculate(sale({ profileKey: "service", taxDate: null }));
    expect(calculation.providerKey).toBe(`${SERVICE}/tax`);
    expect(await code(engine().record({ calculationId: calculation.id, idempotencyKey: "svc-1" }))).toBe("provider_unavailable");
    const open = await findPhisTaxOperation(pool, { siteId: site.id, consumerAddonId: SHOP }, "record", "svc-1");
    expect(open?.state).toBe("indeterminate");
    const recorded = await engine().record({ calculationId: calculation.id, idempotencyKey: "svc-1" });
    expect(recorded).toMatchObject({ kind: "sale", mode: "test", calculationId: calculation.id });
    expect((await readPhisTaxOperation(pool, open!.id))?.state).toBe("succeeded");
    // The recovery is told when Core reserved the command.
    expect(service.submitted).toEqual([open!.createdAt]);
    await engine().reverse({ transactionId: recorded.id, idempotencyKey: "svc-rev-1", reference: "c1", lines: [{ reference: "print", minor: "100" }] });
    expect(await code(engine().reverse({ transactionId: recorded.id, idempotencyKey: "svc-rev-2", reference: "c2", lines: [{ reference: "print", minor: "100" }] }))).toBe("too_many_reversals");
  });

  it("changes a row only when a person confirms, from the date, and tells what was recorded at the old rate since", async () => {
    const pool = await requirePhiTestDatabase();
    const [reduced] = (await listPhisTaxRates(pool, site.id, "rates", "2026-06-01")).filter(row => row.category === "reduced-goods");
    const change = await proposePhisTaxRateChange(pool, site.id, "rates", { kind: "replace", rateId: reduced!.id, validFrom: "2026-06-01", changes: { rate: "2.7" } }, operator);
    expect((await engine().calculate(sale())).lines[1]!.rate).toBe("2.6");
    const confirmed = await confirmPhisTaxRateChange(pool, site.id, change.id, operator);
    expect(confirmed.recordedSince).toBe(1);
    expect((await engine().calculate(sale({ reference: "after-change" }))).lines[1]!.rate).toBe("2.7");
    expect((await engine().calculate(sale({ reference: "before-change", taxDate: "2026-05-31" }))).lines[1]!.rate).toBe("2.6");
    const rejected = await proposePhisTaxRateChange(pool, site.id, "rates", { kind: "close", rateId: confirmed.openedRateId!, validTo: "2026-12-31" }, operator);
    expect((await rejectPhisTaxRateChange(pool, site.id, rejected.id, operator, "Not now")).state).toBe("rejected");
    expect(await code(proposePhisTaxRateChange(pool, site.id, "rates", { kind: "open", validFrom: "2026-01-01",
      row: { country: "AT", region: null, category: "*", taxability: "taxable", rate: "20", jurisdiction: "AT", label: "USt", flags: 0 } }, operator)
      .then(proposed => confirmPhisTaxRateChange(pool, site.id, proposed.id, operator)))).toBe("invalid_state");
    const registrations = (await engine().taxProfileFeatures({ profileKey: "rates" }))!.features.registrations;
    expect(registrations).toHaveLength(1);
    expect(await code(endPhisTaxRegistrationOf(pool, site.id, "rates", (await pool.query<{ id: string }>("SELECT id FROM phis.tax_registrations WHERE site_id = $1", [site.id])).rows[0]!.id, "2026-12-31")))
      .toBe("invalid_state");
  });

  it("proposes what a source reports differently, first source first, and changes nothing until confirmed", async () => {
    const pool = await requirePhiTestDatabase();
    let rate = "2.7";
    const adapter: PhisTaxRateSourceV1 = {
      async probe() { return { accountIdentity: null, coverage: [{ country: "CH", categories: ["reduced-goods"] }], presets: [], flags: 0 }; },
      async reportRates(input) { return input.jurisdictions.map(jurisdiction => ({ jurisdiction, category: input.categories[0]!, outcome: "reported" as const, rate, taxability: "taxable" as const, label: null })); },
    };
    await insertPhisTaxRateSource(pool, { siteId: site.id, key: "ch-rates", providerAddonId: SOURCE, providerKey: `${SOURCE}/rates`, credentialReferences: {}, probe: null, position: null });
    const run = () => syncPhisTaxRates({ pool, siteId: site.id, timeZone: "Europe/Zurich", now: new Date("2026-07-01T10:00:00Z"), signal: new AbortController().signal,
      resolveSource: async () => adapter });
    expect(await run()).toMatchObject({ checked: 1, proposed: 0, silent: 0, unasked: 0 });
    rate = "3";
    expect(await run()).toMatchObject({ checked: 0, proposed: 1 });
    expect(await run()).toMatchObject({ proposed: 0, pending: 1 });
    const [proposal] = await listPhisTaxRateChanges(pool, site.id, { profileKey: "rates", state: "proposed" });
    expect(proposal).toMatchObject({ kind: "replace", proposedBy: "source", sourceKey: "ch-rates", effectiveOn: "2026-07-01", proposal: { rate: "3" } });
    expect((await engine().calculate(sale({ reference: "during-proposal", taxDate: "2026-07-02" }))).lines[1]!.rate).toBe("2.7");
    await confirmPhisTaxRateChange(pool, site.id, proposal!.id, operator, "2026-08-01");
    expect((await engine().calculate(sale({ reference: "after-confirm", taxDate: "2026-08-01" }))).lines[1]!.rate).toBe("3");
  });

  it("reports the live ledger per jurisdiction, rate and currency, sales and reversals apart", async () => {
    const pool = await requirePhiTestDatabase();
    const report = buildPhisTaxReport(await sumPhisTaxReport(pool, site.id, "Europe/Zurich", { from: "2026-01-01", to: "2026-12-31" }));
    const standard = report.find(row => row.profileKey === "rates" && row.rate === "8.1")!;
    // 9900 gross at 8.1 % holds 742 tax: 9158 base; fully reversed.
    expect(standard).toMatchObject({ jurisdiction: "CH", currency: "CHF", taxability: "taxable", sales: { baseMinor: "9158", taxMinor: "742" },
      reversals: { baseMinor: "9158", taxMinor: "742" }, net: { baseMinor: "0", taxMinor: "0" } });
    expect(report.some(row => row.profileKey === "service")).toBe(false);
    const journal = await listPhisTaxJournal(pool, site.id, "Europe/Zurich", { limit: 10 });
    expect(journal.map(entry => entry.kind)).toEqual(["reversal", "sale", "reversal", "reversal", "sale"]);
  });

  it("answers the same input under another reference with a calculation of its own, copied without asking the engine, within the hour", async () => {
    const pool = await requirePhiTestDatabase();
    const input = sale({ profileKey: "service", taxDate: null, reference: "review", lineItems: [item("poster", "2400")], shipping: null, discounts: [] });
    const asked = service.calculations;
    const review = await engine().calculate(input);
    expect(service.calculations).toBe(asked + 1);
    expect((await engine().calculate(input)).id).toBe(review.id);

    // The order placed after the Review step: the same tax under its own id and the order's reference.
    const order = await engine().calculate({ ...input, reference: "order-1" });
    expect(service.calculations).toBe(asked + 1);
    expect(order.id).not.toBe(review.id);
    expect(order).toEqual({ ...review, id: order.id, reference: "order-1" });
    const rows = (await pool.query<{ id: string; binding: unknown; fingerprint: string; created_at: Date; reference: string; asked: string }>(
      `SELECT id::text, binding, fingerprint, created_at, record->>'reference' AS reference, request->>'reference' AS asked FROM phis.tax_calculations
        WHERE id = ANY($1::uuid[]) ORDER BY record->>'reference' DESC`, [[review.id, order.id]])).rows;
    expect(rows.map(row => [row.id, row.reference, row.asked])).toEqual([[review.id, "review", "review"], [order.id, "order-1", "order-1"]]);
    expect(rows[1]!.binding).toEqual(rows[0]!.binding);
    expect(rows[1]!.fingerprint).toBe(rows[0]!.fingerprint);
    // A copy's hour is the engine's answer's: it never starts again.
    expect(rows[1]!.created_at.getTime()).toBe(rows[0]!.created_at.getTime());
    // Each answers its own reference again.
    expect((await engine().calculate({ ...input, reference: "order-1" })).id).toBe(order.id);
    expect((await engine().calculate(input)).id).toBe(review.id);
    expect(service.calculations).toBe(asked + 1);

    // Other lines are another calculation.
    const changed = await engine().calculate({ ...input, reference: "order-1", lineItems: [item("poster", "2400", "general", 2)] });
    expect(service.calculations).toBe(asked + 2);
    expect([review.id, order.id]).not.toContain(changed.id);
    expect(changed.base.minor).toBe("4800");

    // After the hour the engine is asked again, whatever the reference.
    await pool.query("UPDATE phis.tax_calculations SET created_at = created_at - INTERVAL '61 minutes' WHERE id = ANY($1::uuid[])", [[review.id, order.id]]);
    const later = await engine().calculate({ ...input, reference: "order-2" });
    expect(service.calculations).toBe(asked + 3);
    expect([review.id, order.id]).not.toContain(later.id);
    const binding = async (id: string) => (await pool.query<{ binding: unknown }>("SELECT binding FROM phis.tax_calculations WHERE id = $1", [id])).rows[0]!.binding;
    expect(await binding(later.id)).not.toEqual(await binding(review.id));
  });

  it("takes no calculation of a rates profile again once a change is confirmed or a registration added or ended, under any reference", async () => {
    const pool = await requirePhiTestDatabase();
    // A rate confirmed between the Review step and placing: placing calculates at the new rate, so the Shop refuses the order.
    const [reduced] = (await listPhisTaxRates(pool, site.id, "rates", "2026-09-01")).filter(row => row.category === "reduced-goods");
    const change = await proposePhisTaxRateChange(pool, site.id, "rates", { kind: "replace", rateId: reduced!.id, validFrom: "2026-09-01", changes: { rate: "3.2" } }, operator);
    const input = sale({ reference: "review-rate", taxDate: "2026-09-01" });
    const review = await engine().calculate(input);
    expect(review.lines[1]!.rate).toBe("3");
    expect((await engine().calculate(input)).id).toBe(review.id);
    const copy = await engine().calculate({ ...input, reference: "order-before" });
    expect(copy).toEqual({ ...review, id: copy.id, reference: "order-before" });
    await confirmPhisTaxRateChange(pool, site.id, change.id, operator);
    const placed = await engine().calculate({ ...input, reference: "order-rate" });
    expect(placed.lines[1]!.rate).toBe("3.2");
    expect(placed.tax.minor).not.toBe(review.tax.minor);
    const again = await engine().calculate(input);
    expect(again.id).not.toBe(review.id);
    expect(again.lines[1]!.rate).toBe("3.2");
    // From the new table on, reuse holds again.
    expect((await engine().calculate(input)).id).toBe(again.id);

    // A registration added, then ended.
    const registered = sale({ reference: "review-registration", taxDate: "2026-09-02" });
    const first = await engine().calculate(registered);
    expect((await engine().calculate(registered)).id).toBe(first.id);
    const [added] = await addPhisTaxRegistrations(pool, site.id, "rates", { jurisdictions: ["AT"], kind: "other", taxId: null, activeFrom: "2026-01-01", expiresAt: null });
    const afterAdd = await engine().calculate(registered);
    expect(afterAdd.id).not.toBe(first.id);
    expect((await engine().calculate(registered)).id).toBe(afterAdd.id);
    await endPhisTaxRegistrationOf(pool, site.id, "rates", added!, "2026-12-31");
    const afterEnd = await engine().calculate({ ...registered, reference: "order-registration" });
    expect([first.id, afterAdd.id]).not.toContain(afterEnd.id);
    const engines = (await pool.query<{ id: string; engine: { tableAt: string | null } }>("SELECT id::text, engine FROM phis.tax_calculations WHERE id = ANY($1::uuid[])",
      [[first.id, afterAdd.id, afterEnd.id]])).rows;
    expect(new Set(engines.map(row => row.engine.tableAt)).size).toBe(3);
  });

  it("prunes an expired copy nobody recorded and keeps the one recorded beside it", async () => {
    const pool = await requirePhiTestDatabase();
    const input = sale({ reference: "prune-review", lineItems: [item("print", "700")], shipping: null, discounts: [] });
    const review = await engine().calculate(input);
    const order = await engine().calculate({ ...input, reference: "prune-order" });
    expect(order.id).not.toBe(review.id);
    const recorded = await engine().record({ calculationId: order.id, idempotencyKey: "prune-rec", postedAt: "2026-06-02T08:00:00Z" });
    expect(recorded).toMatchObject({ calculationId: order.id, reference: "prune-order" });
    await pool.query("UPDATE phis.tax_calculations SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = ANY($1::uuid[])", [[review.id, order.id]]);
    await prunePhisTaxLedger(pool, 36_500, 1000);
    expect(await engine().getCalculation(review.id)).toBeNull();
    expect((await engine().getCalculation(order.id))?.reference).toBe("prune-order");
    expect(await engine().listTransactions({ reference: "prune-review" })).toEqual([]);
    expect((await engine().listTransactions({ reference: "prune-order" })).map(entry => entry.id)).toEqual([recorded.id]);
  });

  it("takes a reversal back: the sale stands in full again, the report counts it as sold, and the old key is refused", async () => {
    const pool = await requirePhiTestDatabase();
    const calculation = await engine().calculate(sale({ reference: "taken-back" }));
    const recorded = await engine().record({ calculationId: calculation.id, idempotencyKey: "back-rec" });
    const today = recorded.postedAt.slice(0, 4);
    const range = { from: `${today}-01-01`, to: `${Number(today) + 1}-12-31`, profileKey: "rates" };
    const standard = async () => buildPhisTaxReport(await sumPhisTaxReport(pool, site.id, "Europe/Zurich", range)).find(row => row.rate === "8.1")!;
    const before = await standard();

    // Two partial reversals of one sale: the second key is a second one, the first's repeat answers the first.
    const first = await engine().reverse({ transactionId: recorded.id, idempotencyKey: "back-1", reference: "credit-a", lines: [{ reference: "print", minor: "3000" }] });
    expect((await engine().reverse({ transactionId: recorded.id, idempotencyKey: "back-1", reference: "credit-a", lines: [{ reference: "print", minor: "3000" }] })).id).toBe(first.id);
    const second = await engine().reverse({ transactionId: recorded.id, idempotencyKey: "back-2", reference: "credit-b", lines: "all" });
    expect(await code(engine().reverse({ transactionId: recorded.id, idempotencyKey: "back-3", reference: "credit-c", lines: "all" }))).toBe("reversal_exceeds");

    expect(await code(engine().reinstate({ transactionId: recorded.id, idempotencyKey: "in-0", reference: "x" }))).toBe("invalid_state");
    expect(await code(engine(STRANGER).reinstate({ transactionId: second.id, idempotencyKey: "in-0", reference: "x" }))).toBe("not_found");
    const taken = await engine().reinstate({ transactionId: second.id, idempotencyKey: "in-1", reference: "credit-b" });
    expect(taken).toMatchObject({ kind: "reinstatement", reversesId: second.id, calculationId: null, payment: null, total: second.total, tax: second.tax, lines: second.lines });
    expect((await engine().reinstate({ transactionId: second.id, idempotencyKey: "in-1", reference: "credit-b" })).id).toBe(taken.id);
    expect(await code(engine().reinstate({ transactionId: first.id, idempotencyKey: "in-1", reference: "credit-b" }))).toBe("idempotency_conflict");
    expect(await code(engine().reinstate({ transactionId: second.id, idempotencyKey: "in-2", reference: "credit-b" }))).toBe("invalid_state");
    expect(await code(engine().reverse({ transactionId: taken.id, idempotencyKey: "back-4", reference: "c", lines: "all" }))).toBe("invalid_state");
    expect((await engine().listTransactions({ reversesId: second.id })).map(entry => entry.id)).toEqual([taken.id]);
    expect((await listPhisTaxAnswers(pool, site.id, recorded.id)).map(entry => entry.id)).toEqual([first.id, second.id, taken.id]);

    // The taken-back reversal's key is refused; a new one reverses what it had given back.
    expect(await code(engine().reverse({ transactionId: recorded.id, idempotencyKey: "back-2", reference: "credit-b", lines: "all" }))).toBe("invalid_state");
    const anew = await engine().reverse({ transactionId: recorded.id, idempotencyKey: "back-5", reference: "credit-b", lines: "all" });
    expect(anew.lines).toEqual(second.lines);

    // Sales grew by what was sold and by what was taken back, reversals by all three.
    const after = await standard();
    const taxOf = (transaction: { lines: readonly { rate: string | null; taxMinor: string }[] }) =>
      transaction.lines.filter(line => line.rate === "8.1").reduce((sum, line) => sum + BigInt(line.taxMinor), BigInt(0));
    expect(BigInt(after.sales.taxMinor) - BigInt(before.sales.taxMinor)).toBe(taxOf(second));
    expect(BigInt(after.reversals.taxMinor) - BigInt(before.reversals.taxMinor)).toBe(taxOf(first) + taxOf(second) + taxOf(anew));
  });

  it("prints no credit note on a reversal taken back, and takes back none a document names", async () => {
    const pool = await requirePhiTestDatabase();
    await allowPhisBillingSource(pool, site.id, SHOP, ["invoice", "credit-note"]);
    await createPhisBillingSeries(site.id, { key: "invoice", label: "Invoices", template: "TX-{YYYY}-{xxxx}", reset: "yearly", kinds: ["invoice", "credit-note"],
      sources: [SHOP] }, [SHOP]);
    const calculation = await engine().calculate(sale({ reference: "on-account" }));
    const recorded = await engine().record({ calculationId: calculation.id, idempotencyKey: "doc-rec" });
    const actor: PhisBillingActor = { siteId: site.id, addonId: SHOP, actorUserId: null, billingStaff: async () => false, listeners: () => [] };
    const content = (transaction: typeof recorded) => billingContent({
      lines: [{ description: "Order", quantity: "1", unit: null, unitMinor: transaction.total.minor, lineMinor: transaction.total.minor, taxRate: null, taxCategory: "general", servicePeriod: null }],
      totals: { net: { currency: "CHF", minor: (BigInt(transaction.total.minor) - BigInt(transaction.tax.minor)).toString() },
        taxes: transaction.additions.map(addition => ({ rate: addition.rate!, jurisdiction: addition.jurisdiction, base: { currency: "CHF", minor: "0" },
          tax: { currency: "CHF", minor: addition.minor } })), total: transaction.total } }) as PhisBillingDocumentIssueInput["content"];
    const issue = (transaction: typeof recorded, correctsId: string | null) => issuePhisBillingDocument(actor, { kind: correctsId ? "credit-note" : "invoice",
      series: "invoice", idempotencyKey: randomUUID(), label: "Order", subject: null, reference: calculation.reference,
      issuer: { kind: "merchant", name: "Example AG", taxId: calculation.seller.taxId }, content: content(transaction), file: "follows", payment: null,
      taxTransactionId: transaction.id, ...(correctsId ? { correctsId } : {}) }, { declaredKinds: ["invoice", "credit-note"], mayIssueFor: () => false, payRoutes: [] });

    const invoice = await issue(recorded, null);
    const orphan = await engine().reverse({ transactionId: recorded.id, idempotencyKey: "doc-rev-1", reference: "cn-1", lines: "all" });
    const taken = await engine().reinstate({ transactionId: orphan.id, idempotencyKey: "doc-in-1", reference: "cn-1" });
    expect(await code(issue(orphan, invoice.id))).toBe("invalid_input");
    expect(await code(issue(taken, invoice.id))).toBe("invalid_input");
    const reversal = await engine().reverse({ transactionId: recorded.id, idempotencyKey: "doc-rev-2", reference: "cn-2", lines: "all" });
    await issue(reversal, invoice.id);
    expect(await code(engine().reinstate({ transactionId: reversal.id, idempotencyKey: "doc-in-2", reference: "cn-2" }))).toBe("invalid_state");
  });

  it("takes nothing back under a tax service's profile", async () => {
    const calculation = await engine().calculate(sale({ profileKey: "service", taxDate: null, reference: "service-back" }));
    const recorded = await engine().record({ calculationId: calculation.id, idempotencyKey: "svc-back" });
    const reversal = await engine().reverse({ transactionId: recorded.id, idempotencyKey: "svc-back-rev", reference: "c", lines: "all" });
    expect(await code(engine().reinstate({ transactionId: reversal.id, idempotencyKey: "svc-back-in", reference: "c" }))).toBe("invalid_state");
  });
});
