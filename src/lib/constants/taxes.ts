import type { PhisTaxErrorCode, PhisTaxGrantedOperation, PhisTaxRegistrationKind } from "@phis/contracts/taxes";

/** The Add-on id a profile of Core's own rates engine names as its provider (`PhisTaxProfileSummary.providerAddonId`). */
export const PHIS_TAX_CORE_ADDON_ID = "@phis/server";

export const PHIS_TAX_ERROR_CODES: readonly PhisTaxErrorCode[] = [
  "invalid_input", "not_found", "forbidden", "invalid_state", "profile_unavailable", "provider_unavailable", "provider_rejected",
  "idempotency_conflict", "rate_limited", "no_rate", "location_insufficient", "business_tax_ids_unsupported", "calculation_expired",
  "already_recorded", "reversal_exceeds", "too_many_reversals",
];

/** What an engine may answer as a refusal of a calculation or a command; the rest are Core's own to say. */
export const PHIS_TAX_PROVIDER_REJECTIONS: readonly PhisTaxErrorCode[] = [
  "invalid_input", "provider_rejected", "no_rate", "location_insufficient", "business_tax_ids_unsupported", "calculation_expired",
  "reversal_exceeds", "too_many_reversals",
];

/** `phis.tax_profiles.flags`. */
export const PHIS_TAX_PROFILE_FLAG = {
  Enabled: 1 << 0,
  Retired: 1 << 1,
} as const;

/** `phis.tax_profile_grants.operations`: one bit per `PhisTaxGrantedOperation`. */
export const PHIS_TAX_GRANT_OPERATION_BITS: Readonly<Record<PhisTaxGrantedOperation, number>> = {
  calculate: 1 << 0,
  record: 1 << 1,
  reverse: 1 << 2,
  read: 1 << 3,
};

export const PHIS_TAX_REGISTRATION_KINDS: readonly PhisTaxRegistrationKind[] = ["domestic", "oss-union", "oss-non-union", "ioss", "state", "other"];

/** How long a calculation of the rates engine stays recordable (TAXES.md 7.1: 90 days, as Stripe's). */
export const PHIS_TAX_RATES_CALCULATION_SECONDS = 90 * 86_400;
/** The longest validity a tax service may declare for a calculation. */
export const PHIS_TAX_MAX_CALCULATION_SECONDS = 90 * 86_400;
/** A calculation of the same input by the same consumer and profile is answered again for this long. */
export const PHIS_TAX_CALCULATION_REUSE_SECONDS = 60 * 60;
/** A check of a tax id is reused for this long per value. */
export const PHIS_TAX_ID_CHECK_REUSE_SECONDS = 24 * 60 * 60;
/** A check no calculation or transaction refers to is forgotten after this long (`taxes.prune`). */
export const PHIS_TAX_ID_CHECK_KEEP_DAYS = 30;
/** How long after Core last asked an engine about a profile a consumer may ask it again. */
export const PHIS_TAX_PROFILE_REFRESH_SECONDS = 60;
export const PHIS_TAX_CALL_TIMEOUT_MS = 15_000;
/** `coverage`: at most 50 countries x 7 categories per question. */
export const PHIS_TAX_COVERAGE_MAX_COUNTRIES = 50;
/** Ten years after the end of the year posted (MWSTG art. 70, art. 369k VAT Directive). */
export const PHIS_TAX_RETENTION_YEARS = 10;
/** How far ahead a source that `LooksAhead` is asked, so a change is seen before it applies. */
export const PHIS_TAX_RATES_LOOKAHEAD_DAYS = 60;
/**
 * How many days apart `taxes.rates.sync` asks a Site's sources unless the Site set another: monthly (owner,
 * 2026-12-09). VAT rates are announced in advance, and a `LooksAhead` source is asked
 * `PHIS_TAX_RATES_LOOKAHEAD_DAYS` ahead, so a monthly run still sees a change before it applies.
 */
export const PHIS_TAX_RATES_SYNC_DEFAULT_DAYS = 30;
/** "Check now" asks a Site's rate sources at most once in this long, counted from the last run of the job or a person. */
export const PHIS_TAX_RATES_CHECK_NOW_SECONDS = 10 * 60;
/** The most pairs one `reportRates` call is asked about; more are asked in further calls. */
export const PHIS_TAX_RATES_REPORT_BATCH = 400;
export const PHIS_TAX_LABEL_LENGTH = 40;
/** A seller's tax id as printed (a registration's `taxId`), at most this many characters. */
export const PHIS_TAX_PRINTED_ID_LENGTH = 64;
/** The most rows a preset may hand over for one import. */
export const PHIS_TAX_PRESET_MAX_ROWS = 2_000;
/** Operations a tax service left open, asked again per run of `taxes.operations.recover`. */
export const PHIS_TAX_RECOVERY_LIMIT = 100;
/** The label of a tax addition a tax service's lines carry; a service answers no label of its own. */
export const PHIS_TAX_SERVICE_ADDITION_LABEL = "Tax";
