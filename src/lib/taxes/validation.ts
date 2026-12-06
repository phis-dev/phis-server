import type {
  PhisPaymentBusinessTaxIdHandling, PhisPaymentCustomerDetails, PhisPaymentDiscount, PhisPaymentLineItem, PhisPaymentPricingBasis,
  PhisPaymentProviderBinding, PhisPaymentTaxCategory,
} from "@phis/contracts/payments";
import {
  PHIS_TAX_RATES_PROVIDER_KEY, PhisTaxProviderFeatureFlag, PhisTaxRateFlag, PhisTaxRateSourceFeatureFlag,
  type PhisTaxCalculateInput, type PhisTaxCalculationLine, type PhisTaxErrorCode, type PhisTaxIdType, type PhisTaxProviderExecution,
  type PhisTaxProviderFeatures, type PhisTaxRatePreset, type PhisTaxRatePresetRow, type PhisTaxRateReport, type PhisTaxRateSourceProbe,
  type PhisTaxRateTaxability, type PhisTaxability,
} from "@phis/contracts/taxes";
import { PHIS_PAYMENT_CURRENCY_EXPONENTS } from "@phis/contracts/payments";
import { PHIS_PAYMENT_REVERSE_CHARGE_DISCOUNT, PHIS_PAYMENT_TAX_CATEGORIES } from "../constants/payments.ts";
import {
  PHIS_TAX_LABEL_LENGTH, PHIS_TAX_MAX_CALCULATION_SECONDS, PHIS_TAX_PRINTED_ID_LENGTH, PHIS_TAX_PRESET_MAX_ROWS, PHIS_TAX_PROVIDER_REJECTIONS, PHIS_TAX_REGISTRATION_KINDS,
} from "../constants/taxes.ts";
import { PhisPaymentError, validatePhisPaymentCustomerDetails, validatePhisPaymentLines } from "../payments/validation.ts";
import { parsePhiSecretReference } from "../secrets/reference.ts";
import { parsePhisTaxRate } from "./arithmetic.ts";
import { PHIS_TAX_ID_TYPES } from "./tax-id.ts";

export class PhisTaxError extends Error {
  readonly code: PhisTaxErrorCode;
  constructor(code: PhisTaxErrorCode, message = "Tax operation could not be completed.") {
    super(message);
    this.code = code;
    this.name = "PhisTaxError";
  }
}

const invalid = (message?: string): never => { throw new PhisTaxError("invalid_input", message); };

const REFERENCE = /^[^\s\x00-\x1f\x7f]{1,255}$/u;
const PROFILE_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$/;
const COUNTRY = /^[A-Z]{2}$/;
const JURISDICTION = /^[A-Z]{2}(-[A-Z0-9]{1,8})?$/;
const MINOR = /^(0|[1-9][0-9]{0,15})$/;
const RATE_TAXABILITIES: readonly PhisTaxRateTaxability[] = ["taxable", "zero-rated", "exempt", "outside-scope"];
const TAXABILITIES: readonly PhisTaxability[] = [...RATE_TAXABILITIES, "reverse-charge", "not-registered"];

export function requirePhisTaxReference(value: unknown, message?: string): asserts value is string {
  if (typeof value !== "string" || !REFERENCE.test(value)) invalid(message);
}

export function requirePhisTaxProfileKey(value: unknown): asserts value is string {
  if (typeof value !== "string" || !PROFILE_KEY.test(value)) invalid("A tax profile key is lowercase letters, digits, '.', '_' and '-', at most 64.");
}

export function isPhisTaxMinor(value: unknown): value is string {
  return typeof value === "string" && MINOR.test(value);
}

/** A calendar date `YYYY-MM-DD` that exists. */
export function isPhisTaxDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function requirePhisTaxDate(value: unknown, name = "date"): string {
  if (!isPhisTaxDate(value)) invalid(`${name} is a date YYYY-MM-DD.`);
  return value as string;
}

export function isPhisTaxInstant(value: unknown): value is string {
  return typeof value === "string" && INSTANT.test(value) && Number.isFinite(Date.parse(value));
}

export function isPhisTaxCountry(value: unknown): value is string {
  return typeof value === "string" && COUNTRY.test(value);
}

export function isPhisTaxJurisdiction(value: unknown): value is string {
  return typeof value === "string" && JURISDICTION.test(value);
}

export function isPhisTaxCategory(value: unknown): value is PhisPaymentTaxCategory {
  return typeof value === "string" && (PHIS_PAYMENT_TAX_CATEGORIES as readonly string[]).includes(value);
}

export function isPhisTaxRateTaxability(value: unknown): value is PhisTaxRateTaxability {
  return typeof value === "string" && (RATE_TAXABILITIES as readonly string[]).includes(value);
}

/** `YYYY-MM-DD` plus or minus whole days, in the calendar (no time zone enters). */
export function addPhisTaxDays(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** The calendar date of an instant in a time zone (`en-CA` spells `YYYY-MM-DD`). */
export function phisTaxDateIn(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** Runs a payment validator and answers its refusal as the tax contract's `invalid_input`. */
function asTax<T>(work: () => T): T {
  try { return work(); }
  catch (error) { if (error instanceof PhisPaymentError) invalid(error.message === "Payment operation could not be completed." ? undefined : error.message); throw error; }
}

export type PhisTaxNormalizedCalculateInput = {
  profileKey: string;
  reference: string;
  currency: string;
  basis: PhisPaymentPricingBasis;
  taxDate: string | null;
  customer: PhisPaymentCustomerDetails;
  businessTaxIds: PhisPaymentBusinessTaxIdHandling;
  lineItems: PhisPaymentLineItem[];
  shipping: { minor: string; taxCategory: "shipping" } | null;
  discounts: PhisPaymentDiscount[];
  evidence: { ipCountry: string | null };
};

/**
 * A `calculate` input, normalized: the payment's own bounds for lines, shipping and discounts (PAYMENTS.md
 * section 12), the customer of exactly the contract's keys, tax ids only of the types Core checks, no line
 * named `shipping`, and the evidence as a country or `null`.
 */
export function validatePhisTaxCalculateInput(value: unknown): PhisTaxNormalizedCalculateInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const input = value as PhisTaxCalculateInput & Record<string, unknown>;
  const allowed = ["profileKey", "reference", "currency", "basis", "taxDate", "customer", "businessTaxIds", "lineItems", "shipping", "discounts", "evidence"];
  if (Object.keys(input).some(key => !allowed.includes(key))) invalid();
  requirePhisTaxProfileKey(input.profileKey);
  requirePhisTaxReference(input.reference);
  if (typeof input.currency !== "string" || !Object.hasOwn(PHIS_PAYMENT_CURRENCY_EXPONENTS, input.currency)) invalid("currency is an uppercase ISO code a payment accepts.");
  if (input.basis !== "final" && input.basis !== "net") invalid();
  const taxDate = input.taxDate == null ? null : requirePhisTaxDate(input.taxDate, "taxDate");
  if (input.businessTaxIds !== "charge" && input.businessTaxIds !== "reverse-charge") invalid();
  const customer = asTax(() => validatePhisPaymentCustomerDetails(input.customer));
  if (!customer) return invalid("customer is required: its country is what is taxed.");
  if (customer.taxIds.some(id => !(PHIS_TAX_ID_TYPES as readonly string[]).includes(id.type))) invalid("A tax id's type is eu_vat or ch_vat.");
  const lines = asTax(() => validatePhisPaymentLines({ lineItems: input.lineItems, shipping: input.shipping, discounts: input.discounts }));
  if (lines.lineItems.some(line => line.reference === "shipping")) invalid("No line item may be named shipping.");
  // The reverse-charge discount states a calculation's own reduction on a payment; it is never asked for.
  if (lines.discounts.some(discount => discount.reference === PHIS_PAYMENT_REVERSE_CHARGE_DISCOUNT)) invalid("The discount reverse-charge is reserved for a payment's stated reverse charge.");
  let evidence: { ipCountry: string | null } = { ipCountry: null };
  if (input.evidence != null) {
    if (typeof input.evidence !== "object" || Object.keys(input.evidence).some(key => key !== "ipCountry")) invalid();
    const ipCountry = (input.evidence as { ipCountry?: unknown }).ipCountry ?? null;
    if (ipCountry !== null && !isPhisTaxCountry(ipCountry)) invalid("evidence.ipCountry is an ISO country code or null.");
    evidence = { ipCountry: ipCountry as string | null };
  }
  return {
    profileKey: input.profileKey, reference: input.reference, currency: input.currency, basis: input.basis, taxDate, customer,
    businessTaxIds: input.businessTaxIds, lineItems: lines.lineItems, shipping: lines.shipping, discounts: lines.discounts, evidence,
  };
}

export function validatePhisTaxIdType(value: unknown): PhisTaxIdType {
  if (typeof value !== "string" || !(PHIS_TAX_ID_TYPES as readonly string[]).includes(value)) return invalid("type is eu_vat or ch_vat.");
  return value as PhisTaxIdType;
}

function requireFlags(value: unknown, allowed: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || (value & ~allowed) !== 0) throw new Error("flags");
  return value;
}

function requireStrings<T extends string>(value: unknown, allowed: readonly T[]): T[] {
  if (!Array.isArray(value) || value.length > allowed.length || new Set(value).size !== value.length
    || value.some(entry => typeof entry !== "string" || !allowed.includes(entry as T))) throw new Error("list");
  return [...value] as T[];
}

/**
 * What an engine declares a profile can do (`PhisTaxProviderFeatures`), as Core records it. A key or bit Core
 * does not know is refused, as for payments (`profile_unavailable`).
 */
export function validatePhisTaxProviderFeatures(value: unknown): PhisTaxProviderFeatures {
  try {
    if (!value || typeof value !== "object") throw new Error();
    const features = value as Record<string, unknown>;
    const bases = requireStrings(features.bases, ["final", "net"] as const);
    const categories = requireStrings(features.categories, PHIS_PAYMENT_TAX_CATEGORIES);
    const businessTaxIds = requireStrings(features.businessTaxIds, ["charge", "reverse-charge"] as const);
    if (!Array.isArray(features.registrations) || features.registrations.length > 500) throw new Error();
    const registrations = features.registrations.map((entry: Record<string, unknown>) => {
      if (!entry || !isPhisTaxJurisdiction(entry.jurisdiction) || !(PHIS_TAX_REGISTRATION_KINDS as readonly unknown[]).includes(entry.kind)
        || !isPhisTaxDate(entry.activeFrom) || (entry.expiresAt !== null && !isPhisTaxDate(entry.expiresAt))) throw new Error();
      // The seller's tax id under the registration, as printed; the bound of a registration Core keeps itself.
      const taxId = entry.taxId ?? null;
      if (taxId !== null && (typeof taxId !== "string" || taxId.trim() === "" || taxId.length > PHIS_TAX_PRINTED_ID_LENGTH || /[\x00-\x1f\x7f]/.test(taxId))) throw new Error();
      return { jurisdiction: entry.jurisdiction, kind: entry.kind as PhisTaxProviderFeatures["registrations"][number]["kind"],
        activeFrom: entry.activeFrom, expiresAt: entry.expiresAt as string | null, ...(taxId !== null ? { taxId: taxId as string } : {}) };
    });
    if (!Array.isArray(features.location) || features.location.length > 300) throw new Error();
    const location = features.location.map((entry: Record<string, unknown>) => {
      if (!entry || (entry.country !== "*" && !isPhisTaxCountry(entry.country))) throw new Error();
      return { country: entry.country as string, requires: requireStrings(entry.requires, ["postalCode", "region"] as const) };
    });
    if (new Set(location.map(entry => entry.country)).size !== location.length) throw new Error();
    const seconds = features.calculationSeconds;
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 60 || seconds > PHIS_TAX_MAX_CALCULATION_SECONDS) throw new Error();
    const partial = features.maxPartialReversals;
    if (partial !== null && (typeof partial !== "number" || !Number.isInteger(partial) || partial < 0 || partial > 10_000)) throw new Error();
    const flags = requireFlags(features.flags, PhisTaxProviderFeatureFlag.ZeroWhereUnregistered | PhisTaxProviderFeatureFlag.Files);
    if (bases.length === 0 || categories.length === 0 || !businessTaxIds.includes("charge")) throw new Error();
    return { bases, categories, businessTaxIds, registrations, location, calculationSeconds: seconds, maxPartialReversals: partial as number | null, flags };
  } catch {
    throw new PhisTaxError("profile_unavailable", "The tax engine declared features Core does not take.");
  }
}

export function validatePhisTaxProviderBinding(value: unknown): PhisPaymentProviderBinding {
  if (!value || typeof value !== "object") throw new Error("binding");
  const binding = value as Record<string, unknown>;
  if (typeof binding.reference !== "string" || !REFERENCE.test(binding.reference) || !binding.data || typeof binding.data !== "object" || Array.isArray(binding.data)) throw new Error("binding");
  const data: Record<string, string> = {};
  const entries = Object.entries(binding.data as Record<string, unknown>);
  if (entries.length > 32) throw new Error("binding");
  for (const [key, entry] of entries) {
    if (!REFERENCE.test(key) || typeof entry !== "string" || !REFERENCE.test(entry)) throw new Error("binding");
    data[key] = entry;
  }
  return { reference: binding.reference, data };
}

/**
 * A tax service's calculated lines against the lines Core sent: the same references in the same order and
 * category, the amount Core sent (lower only for a `reverse-charge` line under `final`, which costs the gross
 * price less its tax share), canonical amounts, a known taxability, and an expiry within the profile's
 * declared validity. Anything else is `provider_unavailable`: Core never repairs an engine's answer.
 */
export function validatePhisTaxProviderLines(
  value: unknown, sent: readonly { reference: string; taxCategory: PhisPaymentTaxCategory; amountMinor: string }[], basis: PhisPaymentPricingBasis,
): PhisTaxCalculationLine[] {
  try {
    if (!Array.isArray(value) || value.length !== sent.length) throw new Error();
    return value.map((entry: Record<string, unknown>, index) => {
      const asked = sent[index]!;
      if (!entry || entry.reference !== asked.reference || entry.taxCategory !== asked.taxCategory || !isPhisTaxMinor(entry.amountMinor) || !isPhisTaxMinor(entry.taxMinor)
        || typeof entry.taxability !== "string" || !(TAXABILITIES as readonly string[]).includes(entry.taxability)
        || (entry.rate !== null && parsePhisTaxRate(entry.rate) === null) || (entry.jurisdiction !== null && !isPhisTaxJurisdiction(entry.jurisdiction))) throw new Error();
      const reduced = BigInt(entry.amountMinor) < BigInt(asked.amountMinor);
      if (entry.amountMinor !== asked.amountMinor && !(reduced && basis === "final" && entry.taxability === "reverse-charge")) throw new Error();
      if (entry.taxability !== "taxable" && entry.taxMinor !== "0") throw new Error();
      // The tax's name in the engine's words, where it gives one, with the bound of a rate row's label.
      const label = entry.label ?? null;
      if (label !== null && (typeof label !== "string" || label.trim() === "" || label.length > PHIS_TAX_LABEL_LENGTH || /[\x00-\x1f\x7f]/.test(label))) throw new Error();
      return { reference: asked.reference, taxCategory: asked.taxCategory, amountMinor: entry.amountMinor, taxMinor: entry.taxMinor,
        rate: entry.rate as string | null, jurisdiction: entry.jurisdiction as string | null, taxability: entry.taxability as PhisTaxability,
        ...(label !== null ? { label: label as string } : {}) };
    });
  } catch {
    throw new PhisTaxError("provider_unavailable", "The tax service answered lines Core did not ask about.");
  }
}

/** A refusal an engine may give; anything else from it reads as `provider_unavailable`. */
export function phisTaxProviderRejection(code: unknown): PhisTaxErrorCode {
  return typeof code === "string" && (PHIS_TAX_PROVIDER_REJECTIONS as readonly string[]).includes(code) ? code as PhisTaxErrorCode : "provider_rejected";
}

export function validatePhisTaxProviderExecution(value: unknown): PhisTaxProviderExecution {
  try {
    if (!value || typeof value !== "object") throw new Error();
    const execution = value as Record<string, unknown>;
    if (execution.outcome === "applied") return { outcome: "applied", binding: validatePhisTaxProviderBinding(execution.binding) };
    if (execution.outcome === "rejected") return { outcome: "rejected", code: phisTaxProviderRejection(execution.code) };
    if (execution.outcome === "unknown") return { outcome: "unknown" };
    throw new Error();
  } catch {
    return { outcome: "unknown" };
  }
}

/** The calculation's expiry a tax service answers: an instant ahead, no later than the profile's declared validity. */
export function validatePhisTaxProviderExpiry(value: unknown, seconds: number, now: Date): string {
  if (!isPhisTaxInstant(value)) throw new PhisTaxError("provider_unavailable", "The tax service answered no expiry.");
  const at = Date.parse(value);
  if (at <= now.getTime() || at > now.getTime() + seconds * 1000 + 60_000) throw new PhisTaxError("provider_unavailable", "The tax service answered an expiry outside its declared validity.");
  return new Date(at).toISOString();
}

/** A tax profile as the operator states it (`phis tax profile add|set --file`). Grants are given apart. */
export type PhisTaxProfileDraft = {
  key: string;
  providerKey: string;
  mode: "test" | "live";
  homeCountry: string;
  credentialReferences: Readonly<Record<string, string>>;
};

/**
 * Checks a profile draft: Core's rates engine takes no credentials and is `live`; a tax service's references
 * point into its own Add-on's Site secret namespace, as a payment profile's do.
 */
export function validatePhisTaxProfileDraft(value: unknown, siteKey: string, providerAddonId: string | null): PhisTaxProfileDraft {
  const fail = (message: string): never => invalid(`Invalid tax profile: ${message}`);
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("a JSON object.");
  const draft = value as Record<string, unknown>;
  if (Object.keys(draft).some(key => !["key", "providerKey", "mode", "homeCountry", "credentialReferences"].includes(key))) return fail("only key, providerKey, mode, homeCountry, credentialReferences.");
  requirePhisTaxProfileKey(draft.key);
  if (typeof draft.providerKey !== "string") return fail("providerKey.");
  if (draft.mode !== "test" && draft.mode !== "live") return fail("mode is test or live.");
  if (!isPhisTaxCountry(draft.homeCountry)) return fail("homeCountry is an ISO country code.");
  const references = draft.credentialReferences ?? {};
  if (!references || typeof references !== "object" || Array.isArray(references)) return fail("credentialReferences is an object.");
  const entries = Object.entries(references as Record<string, unknown>);
  if (providerAddonId === null) {
    if (draft.providerKey !== PHIS_TAX_RATES_PROVIDER_KEY || draft.mode !== "live" || entries.length > 0) return fail("Core's rates engine is live and takes no credentials.");
  } else {
    if (entries.length > 16) return fail("at most 16 credential references.");
    for (const [slot, reference] of entries) {
      if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(slot) || typeof reference !== "string") return fail(`credential slot ${slot}.`);
      const identity = parsePhiSecretReference(reference);
      if (!identity || identity.siteKey !== siteKey || identity.owner.kind !== "addon" || identity.owner.addonId !== providerAddonId) {
        return fail(`credential ${slot} is not a secret of ${providerAddonId} on this Site.`);
      }
    }
  }
  return { key: draft.key as string, providerKey: draft.providerKey, mode: draft.mode, homeCountry: draft.homeCountry as string,
    credentialReferences: Object.fromEntries(entries) as Record<string, string> };
}

/** Credential references of a rate source, `slot=reference` pairs into its own Add-on's Site secret namespace. */
export function validatePhisTaxSourceCredentials(value: Readonly<Record<string, string>>, siteKey: string, providerAddonId: string): Record<string, string> {
  const entries = Object.entries(value);
  if (entries.length > 16) invalid("At most 16 credential references.");
  for (const [slot, reference] of entries) {
    const identity = parsePhiSecretReference(reference);
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(slot) || !identity || identity.siteKey !== siteKey || identity.owner.kind !== "addon" || identity.owner.addonId !== providerAddonId) {
      invalid(`Credential ${slot} is not a secret of ${providerAddonId} on this Site.`);
    }
  }
  return Object.fromEntries(entries);
}

/** A row as a person or a preset states it, before it has an id and dates of its own. */
export type PhisTaxRateRowDraft = Omit<PhisTaxRatePresetRow, "validFrom">;

/**
 * One row's fields: the country of the customer or `*`, a region only under its country and with a category
 * (the lookup asks a region only with the category), a rate that is "0" for every taxability but `taxable`,
 * the jurisdiction it is owed to, a label as printed, and only the two known bits.
 */
export function validatePhisTaxRateRow(value: unknown): PhisTaxRateRowDraft {
  const fail = (message: string): never => invalid(`Invalid rate row: ${message}`);
  if (!value || typeof value !== "object") return fail("an object.");
  const row = value as Record<string, unknown>;
  if (row.country !== "*" && !isPhisTaxCountry(row.country)) return fail("country is an ISO code or *.");
  if (row.region !== null && (typeof row.region !== "string" || !/^[A-Z]{2}-[A-Z0-9]{1,8}$/.test(row.region))) return fail("region is like US-CA, or null.");
  if (row.category !== "*" && !isPhisTaxCategory(row.category)) return fail("category is a tax category or *.");
  if (row.region !== null && (row.country === "*" || (row.region as string).slice(0, 2) !== row.country || row.category === "*")) {
    return fail("a region belongs to its country and names a category.");
  }
  if (!isPhisTaxRateTaxability(row.taxability)) return fail("taxability is taxable, zero-rated, exempt or outside-scope.");
  const milli = parsePhisTaxRate(row.rate);
  if (milli === null) return fail("rate is a decimal with at most three decimals, at most 100.");
  if (row.taxability !== "taxable" && milli !== 0) return fail("only a taxable row has a rate other than 0.");
  if (!isPhisTaxJurisdiction(row.jurisdiction)) return fail("jurisdiction is an ISO code, optionally -region.");
  if (typeof row.label !== "string" || row.label.trim() === "" || row.label.length > PHIS_TAX_LABEL_LENGTH || /[\x00-\x1f\x7f]/.test(row.label)) return fail(`label is a text of at most ${PHIS_TAX_LABEL_LENGTH}.`);
  let flags: number;
  try { flags = requireFlags(row.flags, PhisTaxRateFlag.ReverseChargeEligible | PhisTaxRateFlag.Sourced); }
  catch { return fail("flags are ReverseChargeEligible and Sourced."); }
  return { country: row.country as string, region: row.region as string | null, category: row.category as PhisTaxRateRowDraft["category"],
    taxability: row.taxability, rate: row.rate as string, jurisdiction: row.jurisdiction as string, label: row.label, flags };
}

/** What a rate source says about itself, checked before Core records it or asks it anything. */
export function validatePhisTaxRateSourceProbe(value: unknown): PhisTaxRateSourceProbe {
  try {
    if (!value || typeof value !== "object") throw new Error();
    const probe = value as Record<string, unknown>;
    if (probe.accountIdentity !== null && (typeof probe.accountIdentity !== "string" || !REFERENCE.test(probe.accountIdentity))) throw new Error();
    if (!Array.isArray(probe.coverage) || probe.coverage.length > 300) throw new Error();
    const coverage = probe.coverage.map((entry: Record<string, unknown>) => {
      if (!entry || !isPhisTaxCountry(entry.country)) throw new Error();
      return { country: entry.country, categories: requireStrings(entry.categories, PHIS_PAYMENT_TAX_CATEGORIES) };
    });
    if (new Set(coverage.map(entry => entry.country)).size !== coverage.length) throw new Error();
    if (!Array.isArray(probe.presets) || probe.presets.length > 100) throw new Error();
    const presets = probe.presets.map((entry: Record<string, unknown>) => {
      if (!entry || typeof entry.key !== "string" || !PROFILE_KEY.test(entry.key) || typeof entry.label !== "string" || entry.label.length < 1 || entry.label.length > 200
        || !isPhisTaxDate(entry.asOf) || !Array.isArray(entry.countries) || entry.countries.length > 300 || entry.countries.some(country => !isPhisTaxCountry(country))) throw new Error();
      return { key: entry.key, label: entry.label, asOf: entry.asOf, countries: [...entry.countries] as string[] };
    });
    if (new Set(presets.map(entry => entry.key)).size !== presets.length) throw new Error();
    const flags = requireFlags(probe.flags, PhisTaxRateSourceFeatureFlag.LooksAhead | PhisTaxRateSourceFeatureFlag.Billed);
    return { accountIdentity: probe.accountIdentity as string | null, coverage, presets, flags };
  } catch {
    throw new PhisTaxError("provider_unavailable", "The rate source described itself in a shape Core does not take.");
  }
}

/**
 * A source's answers against what it was asked: one answer per pair, each pair once and asked, a rate only
 * for `reported` (and "0" for a taxability other than `taxable`). An answer that breaks this is the source
 * not answering: Core keeps every row as confirmed.
 */
export function validatePhisTaxRateReports(value: unknown, asked: readonly { jurisdiction: string; category: PhisPaymentTaxCategory }[]): PhisTaxRateReport[] {
  if (!Array.isArray(value) || value.length !== asked.length) throw new Error("The rate source answered another number of rates than it was asked.");
  const open = new Set(asked.map(pair => `${pair.jurisdiction}|${pair.category}`));
  return value.map((entry: Record<string, unknown>) => {
    const key = `${String(entry?.jurisdiction)}|${String(entry?.category)}`;
    if (!entry || !open.delete(key)) throw new Error("The rate source answered a rate it was not asked for.");
    if (entry.outcome === "unknown") {
      return { jurisdiction: entry.jurisdiction as string, category: entry.category as PhisPaymentTaxCategory, outcome: "unknown", rate: null, taxability: null, label: null };
    }
    const milli = parsePhisTaxRate(entry.rate);
    if (entry.outcome !== "reported" || milli === null || !isPhisTaxRateTaxability(entry.taxability) || (entry.taxability !== "taxable" && milli !== 0)
      || (entry.label !== null && (typeof entry.label !== "string" || entry.label.trim() === "" || entry.label.length > PHIS_TAX_LABEL_LENGTH))) {
      throw new Error("The rate source answered a rate in a shape Core does not take.");
    }
    return { jurisdiction: entry.jurisdiction as string, category: entry.category as PhisPaymentTaxCategory, outcome: "reported",
      rate: entry.rate as string, taxability: entry.taxability, label: entry.label as string | null };
  });
}

/** A preset in full: the summary the probe named and rows Core can write, each `ReverseChargeEligible` at most. */
export function validatePhisTaxRatePreset(value: unknown, key: string): PhisTaxRatePreset {
  try {
    if (!value || typeof value !== "object") throw new Error();
    const preset = value as Record<string, unknown>;
    if (preset.key !== key || typeof preset.label !== "string" || !isPhisTaxDate(preset.asOf) || !Array.isArray(preset.countries)
      || preset.countries.some(country => !isPhisTaxCountry(country)) || !Array.isArray(preset.rows) || preset.rows.length === 0
      || preset.rows.length > PHIS_TAX_PRESET_MAX_ROWS) throw new Error();
    const rows = preset.rows.map((entry: Record<string, unknown>) => {
      const row = validatePhisTaxRateRow(entry);
      if (!isPhisTaxDate(entry.validFrom) || (row.flags & PhisTaxRateFlag.Sourced) !== 0) throw new Error();
      return { ...row, validFrom: entry.validFrom };
    });
    return { key, label: preset.label, asOf: preset.asOf, countries: [...preset.countries] as string[], rows };
  } catch {
    throw new PhisTaxError("provider_unavailable", "The rate source handed over a preset in a shape Core does not take.");
  }
}
