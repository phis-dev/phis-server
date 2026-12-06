import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import type { PhisPaymentMerchantActionPolicy, PhisPaymentProviderBinding } from "@phis/contracts/payments";
import {
  type PhisTaxCalculation, type PhisTaxCalculationLine, type PhisTaxCoverage, type PhisTaxGrantedOperation, type PhisTaxIdCheck, type PhisTaxIdType,
  type PhisTaxProfileFeatures, type PhisTaxProfileSummary, type PhisTaxProviderExecution, type PhisTaxProviderV1, type PhisTaxTransaction,
  type PhisTaxesCapabilityV1,
} from "@phis/contracts/taxes";
import {
  claimPhisTaxProfileRefresh, listPhisTaxProfilesGrantedTo, listPhisTaxRates, listPhisTaxRegistrations, readPhisTaxGrant, readPhisTaxProfile, readPhisTaxSite,
  recordPhisTaxProfileFeatures,
} from "../../db/taxes.mts";
import {
  findPhisTaxOperation, findPhisTaxRecordOperation, findReusablePhisTaxCalculation, findReusablePhisTaxIdCheck, insertPhisTaxCalculation, insertPhisTaxIdCheck,
  insertPhisTaxOperation, insertPhisTaxTransaction, listPhisTaxReversalOperations, listPhisTaxTransactionsOf, readPhisTaxCalculation, readPhisTaxOperation,
  readPhisTaxTransaction, writePhisTaxOperation,
} from "../../db/tax-ledger.mts";
import { withPoolTransaction } from "../db-transaction.ts";
import { PHIS_PAYMENT_TAX_CATEGORIES } from "../constants/payments.ts";
import {
  PHIS_TAX_CALCULATION_REUSE_SECONDS, PHIS_TAX_CALL_TIMEOUT_MS, PHIS_TAX_COVERAGE_MAX_COUNTRIES, PHIS_TAX_ID_CHECK_REUSE_SECONDS,
  PHIS_TAX_PROFILE_REFRESH_SECONDS, PHIS_TAX_RETENTION_YEARS, PHIS_TAX_SERVICE_ADDITION_LABEL,
} from "../constants/taxes.ts";
import {
  calculatePhisTaxWithRates, composePhisTaxTotals, lookupPhisTaxRate, phisTaxEngineLines, splitPhisTaxReversal, type PhisTaxEngineLine,
} from "./calculation.ts";
import { recordPhisTaxRatesFeatures } from "./rate-table.ts";
import { checkPhisTaxIdFormat, phisTaxIdRegistryFor } from "./tax-id.ts";
import {
  PhisTaxError, isPhisTaxCategory, isPhisTaxCountry, isPhisTaxInstant, isPhisTaxMinor, phisTaxDateIn, phisTaxProviderRejection, requirePhisTaxDate,
  requirePhisTaxProfileKey, requirePhisTaxReference, validatePhisTaxCalculateInput, validatePhisTaxIdType, validatePhisTaxProviderBinding,
  validatePhisTaxProviderExecution, validatePhisTaxProviderExpiry, validatePhisTaxProviderFeatures, validatePhisTaxProviderLines,
  type PhisTaxNormalizedCalculateInput,
} from "./validation.ts";
import type { PhisStoredTaxOperation, PhisStoredTaxTransaction, PhisTaxProfile, PhisTaxScope } from "./types.ts";

export type PhisTaxProviderFailure = {
  call: "probe" | "calculate" | "record" | "reverse" | "recover";
  error: unknown;
  meta: { siteId: number; consumerAddonId: string; profileKey: string; operationId?: string };
};

type Options = {
  pool: Pool;
  scope: PhisTaxScope;
  signal: AbortSignal;
  /** The tax service of a profile; never asked for a profile of Core's rates engine. */
  resolveProvider: (profile: PhisTaxProfile) => Promise<PhisTaxProviderV1>;
  merchantAuthorized: (action: "profileRefresh", policy: PhisPaymentMerchantActionPolicy) => Promise<boolean>;
  /** An unverified hook: nothing of `taxes:v1` is reachable from one. */
  unauthenticated?: boolean;
  /** Told what a tax service threw; the engine answers `provider_unavailable` and the constructor logs. */
  providerFailed?: (failure: PhisTaxProviderFailure) => void;
  now?: () => Date;
};

/** JSON with its object keys sorted, so equal inputs give equal fingerprints. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const money = (currency: string, minor: bigint) => ({ currency, minor: minor.toString() });
const retainUntil = (postedDate: string) => `${Number(postedDate.slice(0, 4)) + PHIS_TAX_RETENTION_YEARS}-12-31`;

/**
 * `taxes:v1` for one consumer on one Site (TAXES.md section 7). Core's rates engine computes and records in
 * Core's own transaction; a tax service is asked outside any database transaction, under an operation Core
 * reserved first with one stable provider idempotency key, and an answer it cannot tell leaves the operation
 * `indeterminate` until a repeat of the same command or the recovery job settles it.
 */
export class PhisTaxEngine implements PhisTaxesCapabilityV1 {
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }
  private get pool() { return this.options.pool; }
  private get scope() { return this.options.scope; }
  private now() { return this.options.now?.() ?? new Date(); }
  private signal() { return AbortSignal.any([this.options.signal, AbortSignal.timeout(PHIS_TAX_CALL_TIMEOUT_MS)]); }

  private failed(call: PhisTaxProviderFailure["call"], error: unknown, meta: { profileKey: string; operationId?: string }) {
    this.options.providerFailed?.({ call, error, meta: { siteId: this.scope.siteId, consumerAddonId: this.scope.consumerAddonId, ...meta } });
  }

  private async timeZone() {
    const site = await readPhisTaxSite(this.pool, this.scope.siteId);
    if (!site) throw new PhisTaxError("not_found");
    return site.timeZone;
  }

  /** The profile under this consumer's grant holding the operation; `not_found` otherwise. Never for a hook. */
  private async granted(profileKey: unknown, operation: PhisTaxGrantedOperation) {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    requirePhisTaxProfileKey(profileKey);
    const profile = await readPhisTaxProfile(this.pool, this.scope.siteId, profileKey);
    const grant = profile ? await readPhisTaxGrant(this.pool, this.scope.siteId, profileKey, this.scope.consumerAddonId) : null;
    if (!profile || !grant?.operations.includes(operation)) throw new PhisTaxError("not_found");
    return { profile, grant };
  }

  /** A grant-holding read: `null` where the record is not this consumer's or the grant lacks `read`. */
  private async readable(profileKey: string) {
    try { await this.granted(profileKey, "read"); return true; }
    catch (error) { if (error instanceof PhisTaxError && error.code === "not_found") return false; throw error; }
  }

  private async provider(profile: PhisTaxProfile, call: PhisTaxProviderFailure["call"]) {
    try { return await this.options.resolveProvider(profile); }
    catch (error) {
      if (error instanceof PhisTaxError) throw error;
      this.failed(call, error, { profileKey: profile.key });
      throw new PhisTaxError("provider_unavailable");
    }
  }

  async listTaxProfiles(): Promise<readonly PhisTaxProfileSummary[]> {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    return listPhisTaxProfilesGrantedTo(this.pool, this.scope.siteId, this.scope.consumerAddonId);
  }

  async taxProfileFeatures(input: { profileKey: string }): Promise<PhisTaxProfileFeatures | null> {
    const { profile } = await this.granted(input?.profileKey, "read");
    return profile.features && profile.probedAt ? { profileKey: profile.key, recordedAt: profile.probedAt, features: profile.features } : null;
  }

  /**
   * Asks the engine again and records the answer: a merchant's act under `merchantActions.profileRefresh`,
   * at most once a minute. A rates profile's answer is its table's.
   */
  async refreshTaxProfileFeatures(input: { profileKey: string }): Promise<PhisTaxProfileFeatures> {
    const { profile, grant } = await this.granted(input?.profileKey, "read");
    const policy = grant.merchantActions.profileRefresh;
    if (!policy || !await this.options.merchantAuthorized("profileRefresh", policy)) throw new PhisTaxError("forbidden");
    if (!profile.enabled || profile.retired) throw new PhisTaxError("profile_unavailable");
    const claim = await claimPhisTaxProfileRefresh(this.pool, profile, PHIS_TAX_PROFILE_REFRESH_SECONDS);
    if (claim !== "claimed") throw new PhisTaxError(claim === "rate_limited" ? "rate_limited" : "profile_unavailable");
    if (profile.providerAddonId === null) return recordPhisTaxRatesFeatures(this.pool, profile);
    const provider = await this.provider(profile, "probe");
    let probe;
    try { probe = await provider.probe({ signal: this.signal() }); }
    catch (error) { this.failed("probe", error, { profileKey: profile.key }); throw new PhisTaxError("provider_unavailable"); }
    if (!probe || probe.mode !== profile.mode || typeof probe.accountIdentity !== "string") throw new PhisTaxError("profile_unavailable", "The tax service answered for another mode or no account.");
    return recordPhisTaxProfileFeatures(this.pool, profile, probe.accountIdentity, validatePhisTaxProviderFeatures(probe.features));
  }

  async coverage(input: Parameters<PhisTaxesCapabilityV1["coverage"]>[0]): Promise<readonly PhisTaxCoverage[]> {
    const { profile } = await this.granted(input?.profileKey, "read");
    if (profile.providerAddonId !== null) throw new PhisTaxError("invalid_state", "A tax service's coverage is its registrations.");
    if (!Array.isArray(input.countries) || input.countries.length === 0 || input.countries.length > PHIS_TAX_COVERAGE_MAX_COUNTRIES
      || input.countries.some(country => !isPhisTaxCountry(country)) || new Set(input.countries).size !== input.countries.length) {
      throw new PhisTaxError("invalid_input", `countries are 1 to ${PHIS_TAX_COVERAGE_MAX_COUNTRIES} ISO codes, each once.`);
    }
    if (!Array.isArray(input.categories) || input.categories.length === 0 || input.categories.length > PHIS_PAYMENT_TAX_CATEGORIES.length
      || input.categories.some(category => !isPhisTaxCategory(category)) || new Set(input.categories).size !== input.categories.length) {
      throw new PhisTaxError("invalid_input", "categories are tax categories, each once.");
    }
    const date = input.date == null ? phisTaxDateIn(this.now(), await this.timeZone()) : requirePhisTaxDate(input.date);
    const rows = await listPhisTaxRates(this.pool, profile.siteId, profile.key, date);
    return input.countries.flatMap(country => input.categories.map(category => {
      const row = lookupPhisTaxRate(rows, country, null, category, date);
      if (!row) return { country, category, row: null };
      const { rateMilli: _milli, silentSince: _silent, ...plain } = row;
      return { country, category, row: plain };
    }));
  }

  /** Core's check of a tax id, kept and reused for 24 hours per value and level. */
  private async check(type: PhisTaxIdType, value: string, country: string, level: "format" | "registry"): Promise<{ id: string; check: PhisTaxIdCheck }> {
    const format = checkPhisTaxIdFormat(type, value, country);
    // No registry is named in this release (`phisTaxIdRegistryFor`): a check asked at `registry` answers at `format`.
    const effective = level === "registry" && phisTaxIdRegistryFor(type, country) !== null ? "registry" : "format";
    const key = { type, value: format.value, country, level: effective } as const;
    const reused = await findReusablePhisTaxIdCheck(this.pool, this.scope.siteId, key, PHIS_TAX_ID_CHECK_REUSE_SECONDS);
    if (reused) return reused;
    const check: PhisTaxIdCheck = { ...key, result: format.result, checkedAt: this.now().toISOString(), registry: null };
    const id = randomUUID();
    await insertPhisTaxIdCheck(this.pool, this.scope.siteId, id, check);
    return { id, check };
  }

  async validateTaxId(input: Parameters<PhisTaxesCapabilityV1["validateTaxId"]>[0]): Promise<PhisTaxIdCheck> {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    const type = validatePhisTaxIdType(input?.type);
    if (typeof input.value !== "string" || input.value.trim() === "" || input.value.length > 64) throw new PhisTaxError("invalid_input", "value is the id as entered, at most 64.");
    if (!isPhisTaxCountry(input.country)) throw new PhisTaxError("invalid_input", "country is an ISO code.");
    if (input.level !== "format" && input.level !== "registry") throw new PhisTaxError("invalid_input", "level is format or registry.");
    // It comes with `calculate`: the consumer holds that on some profile of the Site.
    const profiles = await listPhisTaxProfilesGrantedTo(this.pool, this.scope.siteId, this.scope.consumerAddonId);
    let allowed = false;
    for (const profile of profiles) {
      const grant = await readPhisTaxGrant(this.pool, this.scope.siteId, profile.profileKey, this.scope.consumerAddonId);
      if (grant?.operations.includes("calculate")) { allowed = true; break; }
    }
    if (!allowed) throw new PhisTaxError("forbidden");
    return (await this.check(type, input.value, input.country, input.level)).check;
  }

  async calculate(raw: Parameters<PhisTaxesCapabilityV1["calculate"]>[0]): Promise<PhisTaxCalculation> {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    const input = validatePhisTaxCalculateInput(structuredClone(raw));
    const { profile } = await this.granted(input.profileKey, "calculate");
    if (!profile.enabled || profile.retired || !profile.features) throw new PhisTaxError("profile_unavailable");
    const features = profile.features;
    if (!features.bases.includes(input.basis)) throw new PhisTaxError("invalid_input", `The profile does not calculate under ${input.basis}.`);
    if (!features.businessTaxIds.includes(input.businessTaxIds)) throw new PhisTaxError("business_tax_ids_unsupported");
    const location = features.location.find(entry => entry.country === input.customer.country) ?? features.location.find(entry => entry.country === "*");
    if (location?.requires.some(field => input.customer[field] === null)) throw new PhisTaxError("location_insufficient");
    const timeZone = await this.timeZone();
    const taxDate = input.taxDate ?? phisTaxDateIn(this.now(), timeZone);
    const request = { ...input, taxDate };
    const fingerprint = createHash("sha256").update(canonical(request)).digest("hex");
    const reused = await findReusablePhisTaxCalculation(this.pool, this.scope, profile.key, profile.revision, fingerprint, PHIS_TAX_CALCULATION_REUSE_SECONDS);
    if (reused) return reused.record;

    // Core validates before it hands an id to any engine, and hands it over only where it passed.
    const asked = input.businessTaxIds === "reverse-charge" ? input.customer.taxIds[0] ?? null : null;
    const checked = asked ? await this.check(asked.type as PhisTaxIdType, asked.value, input.customer.country, "registry") : null;
    const passed = checked?.check.result === "valid" ? checked.check : null;
    const lines = phisTaxEngineLines(input);
    const outcome = profile.providerAddonId === null
      ? await this.calculateWithRates(profile, input, lines, taxDate, passed)
      : await this.calculateWithService(profile, input, lines, taxDate, passed);
    const totals = composePhisTaxTotals(outcome.lines, input.basis, outcome.labelOf);
    const record: PhisTaxCalculation = {
      id: randomUUID(), profileKey: profile.key, providerKey: profile.providerKey, reference: input.reference, currency: input.currency, basis: input.basis, taxDate,
      customer: input.customer, taxId: checked?.check ?? null, seller: outcome.seller, lines: outcome.lines, additions: totals.additions,
      base: money(input.currency, totals.base), tax: money(input.currency, totals.tax), total: money(input.currency, totals.total), expiresAt: outcome.expiresAt,
      flags: totals.flags,
    };
    await insertPhisTaxCalculation(this.pool, this.scope, { record, profileRevision: profile.revision, fingerprint, request, binding: outcome.binding,
      rateIds: outcome.rateIds, taxIdCheckId: checked?.id ?? null, evidence: input.evidence });
    return record;
  }

  private async calculateWithRates(profile: PhisTaxProfile, input: PhisTaxNormalizedCalculateInput, lines: PhisTaxEngineLine[], taxDate: string, taxId: PhisTaxIdCheck | null) {
    const rows = await listPhisTaxRates(this.pool, profile.siteId, profile.key, taxDate);
    const result = calculatePhisTaxWithRates({ lines, basis: input.basis, country: input.customer.country, region: input.customer.region, date: taxDate, rows,
      homeCountry: profile.homeCountry, reverseChargeCountry: taxId?.country ?? null });
    const registrations = await listPhisTaxRegistrations(this.pool, profile.siteId, profile.key);
    const active = (jurisdiction: string) => registrations.find(entry => entry.jurisdiction === jurisdiction && entry.activeFrom <= taxDate
      && (entry.expiresAt === null || entry.expiresAt >= taxDate));
    const taxed = [...new Set(result.lines.filter(line => line.taxability === "taxable").map(line => line.jurisdiction!))];
    const seller = { country: profile.homeCountry, taxId: (taxed.length === 1 ? active(taxed[0]!)?.taxId : null) ?? active(profile.homeCountry)?.taxId ?? null };
    const labels = new Map(result.lines.map((line, index) => [line.reference, result.rows[index]!.label]));
    return {
      lines: result.lines, rateIds: result.rows.map(row => row.id), binding: null, seller,
      labelOf: (line: PhisTaxCalculationLine) => labels.get(line.reference) ?? PHIS_TAX_SERVICE_ADDITION_LABEL,
      expiresAt: new Date(this.now().getTime() + profile.features!.calculationSeconds * 1000).toISOString(),
    };
  }

  private async calculateWithService(profile: PhisTaxProfile, input: PhisTaxNormalizedCalculateInput, lines: PhisTaxEngineLine[], taxDate: string, taxId: PhisTaxIdCheck | null) {
    const provider = await this.provider(profile, "calculate");
    let answer;
    try {
      answer = await provider.calculate({ currency: input.currency, basis: input.basis, taxDate,
        customer: { ...input.customer, taxIds: taxId ? [{ type: taxId.type, value: taxId.value }] : [] },
        lines: lines.map(line => ({ ...line })), signal: this.signal() });
    } catch (error) {
      this.failed("calculate", error, { profileKey: profile.key });
      throw new PhisTaxError("provider_unavailable");
    }
    if (answer?.outcome === "rejected") throw new PhisTaxError(phisTaxProviderRejection(answer.code));
    if (answer?.outcome !== "calculated") throw new PhisTaxError("provider_unavailable", "The tax service answered no calculation.");
    let binding: PhisPaymentProviderBinding;
    try { binding = validatePhisTaxProviderBinding(answer.binding); }
    catch { throw new PhisTaxError("provider_unavailable", "The tax service answered no binding."); }
    return {
      lines: validatePhisTaxProviderLines(answer.lines, lines, input.basis), rateIds: null, binding,
      // Who sells is the profile's home country; a tax service names no printed tax id of the seller (TAXES.md section 20, open).
      seller: { country: profile.homeCountry, taxId: null },
      labelOf: () => PHIS_TAX_SERVICE_ADDITION_LABEL,
      expiresAt: validatePhisTaxProviderExpiry(answer.expiresAt, profile.features!.calculationSeconds, this.now()),
    };
  }

  async getCalculation(calculationId: string): Promise<PhisTaxCalculation | null> {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    requirePhisTaxReference(calculationId);
    const stored = await readPhisTaxCalculation(this.pool, this.scope.siteId, calculationId, this.scope.consumerAddonId);
    return stored && await this.readable(stored.record.profileKey) ? stored.record : null;
  }

  async getTransaction(transactionId: string): Promise<PhisTaxTransaction | null> {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    requirePhisTaxReference(transactionId);
    const stored = await readPhisTaxTransaction(this.pool, this.scope.siteId, transactionId, this.scope.consumerAddonId);
    return stored && await this.readable(stored.record.profileKey) ? stored.record : null;
  }

  async listTransactions(input: { reference?: string; reversesId?: string }): Promise<readonly PhisTaxTransaction[]> {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    if (!input || (input.reference === undefined) === (input.reversesId === undefined)) throw new PhisTaxError("invalid_input", "Name exactly one of reference and reversesId.");
    const filter = input.reference !== undefined ? { reference: input.reference } : { reversesId: input.reversesId! };
    requirePhisTaxReference("reference" in filter ? filter.reference : filter.reversesId);
    const found = await listPhisTaxTransactionsOf(this.pool, this.scope, filter);
    const readable = new Map<string, boolean>();
    const result: PhisTaxTransaction[] = [];
    for (const transaction of found) {
      if (!readable.has(transaction.profileKey)) readable.set(transaction.profileKey, await this.readable(transaction.profileKey));
      if (readable.get(transaction.profileKey)) result.push(transaction);
    }
    return result;
  }

  /**
   * The same key answers the same transaction; a different request under it is `idempotency_conflict`, a
   * failed one its refusal again, and an open one of a tax service is settled first.
   */
  private async replay(operation: PhisStoredTaxOperation, request: Record<string, unknown>): Promise<PhisTaxTransaction> {
    if (!isDeepStrictEqual(operation.request, request)) throw new PhisTaxError("idempotency_conflict");
    if (operation.state === "failed") throw new PhisTaxError(phisTaxProviderRejection(operation.errorCode));
    if (operation.state !== "succeeded") return this.recover(operation);
    const stored = await readPhisTaxTransaction(this.pool, this.scope.siteId, operation.transactionId, this.scope.consumerAddonId);
    if (!stored) throw new PhisTaxError("not_found");
    return stored.record;
  }

  async record(raw: Parameters<PhisTaxesCapabilityV1["record"]>[0]): Promise<PhisTaxTransaction> {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    const input = structuredClone(raw);
    requirePhisTaxReference(input?.calculationId);
    requirePhisTaxReference(input.idempotencyKey);
    if (input.postedAt != null && !isPhisTaxInstant(input.postedAt)) throw new PhisTaxError("invalid_input", "postedAt is an instant.");
    const request = { calculationId: input.calculationId, postedAt: input.postedAt ?? null };
    const calculation = await readPhisTaxCalculation(this.pool, this.scope.siteId, input.calculationId, this.scope.consumerAddonId);
    if (!calculation) throw new PhisTaxError("not_found");
    const { profile } = await this.granted(calculation.record.profileKey, "record");
    const previous = await findPhisTaxOperation(this.pool, this.scope, "record", input.idempotencyKey);
    if (previous) return this.replay(previous, request);
    if (await findPhisTaxRecordOperation(this.pool, calculation.record.id)) throw new PhisTaxError("already_recorded");
    // A tax service's profile that changed since (another credential, a new probe) records none of its older calculations.
    if (!profile.enabled || profile.retired || (profile.providerAddonId !== null && profile.revision !== calculation.profileRevision)) throw new PhisTaxError("profile_unavailable");
    const now = this.now();
    if (Date.parse(calculation.record.expiresAt) <= now.getTime()) throw new PhisTaxError("calculation_expired");
    const timeZone = await this.timeZone();
    const postedAt = new Date(input.postedAt ?? now.toISOString()).toISOString();
    const postedDate = phisTaxDateIn(new Date(postedAt), timeZone);
    if (postedDate < calculation.record.taxDate) throw new PhisTaxError("invalid_input", "postedAt lies before the tax date's day.");
    const c = calculation.record;
    const transaction: PhisTaxTransaction = {
      id: randomUUID(), kind: "sale", profileKey: c.profileKey, providerKey: c.providerKey, mode: profile.mode, reference: c.reference, calculationId: c.id,
      reversesId: null, postedAt, currency: c.currency, basis: c.basis, customer: c.customer, taxId: c.taxId, seller: c.seller,
      evidence: { ipCountry: calculation.evidence.ipCountry, instrumentCountry: null }, lines: c.lines, additions: c.additions, base: c.base, tax: c.tax,
      total: c.total, payment: null, flags: c.flags, createdAt: now.toISOString(),
    };
    const operation: PhisStoredTaxOperation = {
      id: randomUUID(), siteId: this.scope.siteId, consumerAddonId: this.scope.consumerAddonId, profileKey: profile.key, action: "record",
      idempotencyKey: input.idempotencyKey, request, transactionId: transaction.id, calculationId: c.id, reversesId: null,
      command: { provider: null, lines: [...c.lines], reference: c.reference, postedAt, mode: null }, providerIdempotencyKey: "",
      state: "succeeded", errorCode: null, binding: null,
    };
    operation.providerIdempotencyKey = `phis-tax-${operation.id}`;
    const insert = { record: transaction, consumerAddonId: this.scope.consumerAddonId, siteId: this.scope.siteId, reversalMode: null, binding: null,
      taxIdCheckId: calculation.taxIdCheckId, rateIds: calculation.rateIds ?? [], retainUntil: retainUntil(postedDate) };
    if (profile.providerAddonId === null) {
      // The rates engine records inside Core's own transaction: nothing here can be indeterminate.
      const written = await this.reserved(() => withPoolTransaction(this.pool, async db => {
        await insertPhisTaxOperation(db, operation);
        await insertPhisTaxTransaction(db, insert);
        return transaction;
      }), request, "record", input.idempotencyKey);
      return "replayed" in written ? written.replayed : written.value;
    }
    operation.state = "pending";
    operation.command.provider = { action: "record", operationId: operation.id, transactionId: transaction.id, providerIdempotencyKey: operation.providerIdempotencyKey,
      calculation: calculation.binding!, postedAt };
    const reservation = await this.reserved(() => insertPhisTaxOperation(this.pool, operation), request, "record", input.idempotencyKey);
    if ("replayed" in reservation) return reservation.replayed;
    return this.send(profile, operation, insert, false);
  }

  /**
   * A reservation that lost a race to the same key answers what won (`replayed`); one that lost a calculation
   * to another key is `already_recorded`.
   */
  private async reserved<T>(work: () => Promise<T>, request: Record<string, unknown>, action: "record" | "reverse", key: string)
    : Promise<{ value: T } | { replayed: PhisTaxTransaction }> {
    try { return { value: await work() }; }
    catch (error) {
      if (!(error instanceof PhisTaxError) || error.code !== "idempotency_conflict") throw error;
      const winner = await findPhisTaxOperation(this.pool, this.scope, action, key);
      if (winner) return { replayed: await this.replay(winner, request) };
      throw new PhisTaxError(action === "record" ? "already_recorded" : "idempotency_conflict");
    }
  }

  async reverse(raw: Parameters<PhisTaxesCapabilityV1["reverse"]>[0]): Promise<PhisTaxTransaction> {
    if (this.options.unauthenticated) throw new PhisTaxError("forbidden");
    const input = structuredClone(raw);
    requirePhisTaxReference(input?.transactionId);
    requirePhisTaxReference(input.idempotencyKey);
    requirePhisTaxReference(input.reference);
    let asked: "all" | { reference: string; minor: string }[];
    if (input.lines === "all") asked = "all";
    else {
      if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > 201) throw new PhisTaxError("invalid_input", "lines is all, or 1 to 201 lines.");
      asked = input.lines.map(line => {
        if (!line || Object.keys(line).some(key => key !== "reference" && key !== "minor")) throw new PhisTaxError("invalid_input");
        requirePhisTaxReference(line.reference);
        if (!isPhisTaxMinor(line.minor) || line.minor === "0") throw new PhisTaxError("invalid_input", "A line's minor is a positive amount.");
        return { reference: line.reference, minor: line.minor };
      });
    }
    const request = { transactionId: input.transactionId, reference: input.reference, lines: asked };
    const sale = await readPhisTaxTransaction(this.pool, this.scope.siteId, input.transactionId, this.scope.consumerAddonId);
    if (!sale) throw new PhisTaxError("not_found");
    if (sale.record.kind !== "sale") throw new PhisTaxError("invalid_state", "A reversal is not reversed again.");
    // A retired or disabled profile still reverses its old transactions.
    const { profile } = await this.granted(sale.record.profileKey, "reverse");
    const previous = await findPhisTaxOperation(this.pool, this.scope, "reverse", input.idempotencyKey);
    if (previous) return this.replay(previous, request);
    const now = this.now();
    const postedAt = now.toISOString();
    const postedDate = phisTaxDateIn(now, await this.timeZone());
    const operationId = randomUUID();
    const transactionId = randomUUID();
    const reservation = await this.reserved(() => withPoolTransaction(this.pool, async db => {
      await readPhisTaxTransaction(db, this.scope.siteId, sale.record.id, this.scope.consumerAddonId, true);
      const reversals = await listPhisTaxReversalOperations(db, sale.record.id);
      const reversed = new Map<string, { amount: bigint; tax: bigint }>();
      for (const reversal of reversals) {
        for (const line of reversal.command.lines) {
          const sum = reversed.get(line.reference) ?? { amount: BigInt(0), tax: BigInt(0) };
          reversed.set(line.reference, { amount: sum.amount + BigInt(line.amountMinor), tax: sum.tax + BigInt(line.taxMinor) });
        }
      }
      const lines = splitPhisTaxReversal(sale.record.lines, sale.record.basis, reversed, asked);
      const mode = asked === "all" && reversals.length === 0 ? "full" as const : "partial" as const;
      const partials = reversals.filter(reversal => reversal.command.mode === "partial").length;
      const max = profile.features?.maxPartialReversals ?? null;
      if (mode === "partial" && max !== null && partials + 1 > max) throw new PhisTaxError("too_many_reversals");
      const operation: PhisStoredTaxOperation = {
        id: operationId, siteId: this.scope.siteId, consumerAddonId: this.scope.consumerAddonId, profileKey: profile.key, action: "reverse",
        idempotencyKey: input.idempotencyKey, request, transactionId, calculationId: null, reversesId: sale.record.id,
        command: { provider: null, lines, reference: input.reference, postedAt, mode }, providerIdempotencyKey: `phis-tax-${operationId}`,
        state: profile.providerAddonId === null ? "succeeded" : "pending", errorCode: null, binding: null,
      };
      if (profile.providerAddonId !== null) {
        operation.command.provider = { action: "reverse", operationId, transactionId, providerIdempotencyKey: operation.providerIdempotencyKey,
          original: sale.binding!, mode, lines: mode === "full" ? [] : lines.map(line => ({ reference: line.reference, amountMinor: line.amountMinor, taxMinor: line.taxMinor })),
          postedAt };
      }
      await insertPhisTaxOperation(db, operation);
      const insert = this.reversalInsert(sale, operation, postedDate);
      if (profile.providerAddonId === null) await insertPhisTaxTransaction(db, insert);
      return { operation, insert };
    }), request, "reverse", input.idempotencyKey);
    if ("replayed" in reservation) return reservation.replayed;
    const { operation, insert } = reservation.value;
    if (profile.providerAddonId === null) return insert.record;
    return this.send(profile, operation, insert, false);
  }

  /** The reversal as it is written once applied: the sale's facts, the split lines and their totals. */
  private reversalInsert(sale: PhisStoredTaxTransaction, operation: PhisStoredTaxOperation, postedDate: string) {
    const s = sale.record;
    const labels = new Map(s.additions.map(addition => [`${addition.jurisdiction ?? ""}|${addition.rate ?? ""}`, addition.label]));
    const totals = composePhisTaxTotals(operation.command.lines, s.basis, line => labels.get(`${line.jurisdiction ?? ""}|${line.rate ?? ""}`) ?? PHIS_TAX_SERVICE_ADDITION_LABEL);
    const record: PhisTaxTransaction = {
      id: operation.transactionId, kind: "reversal", profileKey: s.profileKey, providerKey: s.providerKey, mode: s.mode, reference: operation.command.reference,
      calculationId: null, reversesId: s.id, postedAt: operation.command.postedAt, currency: s.currency, basis: s.basis, customer: s.customer, taxId: s.taxId,
      seller: s.seller, evidence: s.evidence, lines: operation.command.lines, additions: totals.additions, base: money(s.currency, totals.base),
      tax: money(s.currency, totals.tax), total: money(s.currency, totals.total), payment: null, flags: totals.flags, createdAt: new Date().toISOString(),
    };
    return { record, consumerAddonId: sale.consumerAddonId, siteId: sale.siteId, reversalMode: operation.command.mode, binding: null as PhisPaymentProviderBinding | null,
      taxIdCheckId: null, rateIds: [] as (string | null)[], retainUntil: retainUntil(postedDate) };
  }

  /**
   * Sends a reserved command to the tax service (or, `recover`, asks it to settle an open one) outside any
   * database transaction, then applies what it answered: `applied` writes the transaction with its binding,
   * `rejected` fails the operation with the refusal, anything it cannot tell leaves it `indeterminate`.
   */
  private async send(profile: PhisTaxProfile, operation: PhisStoredTaxOperation, insert: Parameters<typeof insertPhisTaxTransaction>[1], recover: boolean): Promise<PhisTaxTransaction> {
    const command = operation.command.provider!;
    let execution: PhisTaxProviderExecution;
    try {
      const provider = await this.provider(profile, recover ? "recover" : command.action);
      const signal = this.signal();
      const raw = recover ? await provider.recover({ command: { ...command, signal }, binding: operation.binding })
        : command.action === "record" ? await provider.record({ ...command, signal }) : await provider.reverse({ ...command, signal });
      execution = validatePhisTaxProviderExecution(raw);
    } catch (error) {
      if (!(error instanceof PhisTaxError)) this.failed(recover ? "recover" : command.action, error, { profileKey: profile.key, operationId: operation.id });
      execution = { outcome: "unknown" };
    }
    if (execution.outcome === "unknown") {
      await writePhisTaxOperation(this.pool, operation.id, { state: "indeterminate" });
      throw new PhisTaxError("provider_unavailable", "The tax service's answer is not known yet; the same request settles it.");
    }
    if (execution.outcome === "rejected") {
      await writePhisTaxOperation(this.pool, operation.id, { state: "failed", errorCode: execution.code });
      throw new PhisTaxError(execution.code);
    }
    const binding = execution.binding;
    return withPoolTransaction(this.pool, async db => {
      const current = await readPhisTaxOperation(db, operation.id, true);
      if (current?.state === "succeeded") return (await readPhisTaxTransaction(db, operation.siteId, operation.transactionId, null))!.record;
      await insertPhisTaxTransaction(db, { ...insert, binding });
      await writePhisTaxOperation(db, operation.id, { state: "succeeded", binding });
      return insert.record;
    });
  }

  /** Settles an open operation of a tax service: by the same request again, or by `taxes.operations.recover`. */
  async recover(operation: PhisStoredTaxOperation): Promise<PhisTaxTransaction> {
    const profile = await readPhisTaxProfile(this.pool, operation.siteId, operation.profileKey);
    if (!profile || profile.providerAddonId === null || !operation.command.provider) throw new PhisTaxError("invalid_state");
    const timeZone = await this.timeZone();
    const postedDate = phisTaxDateIn(new Date(operation.command.postedAt), timeZone);
    let insert: Parameters<typeof insertPhisTaxTransaction>[1];
    if (operation.action === "record") {
      const calculation = await readPhisTaxCalculation(this.pool, operation.siteId, operation.calculationId!, operation.consumerAddonId);
      if (!calculation) throw new PhisTaxError("not_found");
      const c = calculation.record;
      insert = { record: { id: operation.transactionId, kind: "sale", profileKey: c.profileKey, providerKey: c.providerKey, mode: profile.mode, reference: c.reference,
        calculationId: c.id, reversesId: null, postedAt: operation.command.postedAt, currency: c.currency, basis: c.basis, customer: c.customer, taxId: c.taxId,
        seller: c.seller, evidence: { ipCountry: calculation.evidence.ipCountry, instrumentCountry: null }, lines: c.lines, additions: c.additions, base: c.base,
        tax: c.tax, total: c.total, payment: null, flags: c.flags, createdAt: new Date().toISOString() },
      consumerAddonId: operation.consumerAddonId, siteId: operation.siteId, reversalMode: null, binding: null, taxIdCheckId: calculation.taxIdCheckId,
      rateIds: [], retainUntil: retainUntil(postedDate) };
    } else {
      const sale = await readPhisTaxTransaction(this.pool, operation.siteId, operation.reversesId!, operation.consumerAddonId);
      if (!sale) throw new PhisTaxError("not_found");
      insert = this.reversalInsert(sale, operation, postedDate);
    }
    return this.send(profile, operation, insert, true);
  }
}
