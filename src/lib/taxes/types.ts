import type { PhisPaymentProviderBinding, PhisPaymentMerchantActionPolicy } from "@phis/contracts/payments";
import type {
  PhisTaxCalculation, PhisTaxCalculationLine, PhisTaxGrantedOperation, PhisTaxProviderCommand, PhisTaxProviderFeatures, PhisTaxRateReport,
  PhisTaxRateSourceProbe, PhisTaxTransaction,
} from "@phis/contracts/taxes";
import type { PhisTaxRateRowDraft } from "./validation.ts";

/** A tax profile as Core keeps it (`phis.tax_profiles`). `providerAddonId` is `null` for Core's rates engine. */
export type PhisTaxProfile = {
  siteId: number;
  key: string;
  providerKey: string;
  providerAddonId: string | null;
  mode: "test" | "live";
  homeCountry: string;
  credentialReferences: Readonly<Record<string, string>>;
  accountIdentity: string | null;
  revision: number;
  enabled: boolean;
  retired: boolean;
  probedAt: string | null;
  features: PhisTaxProviderFeatures | null;
};

/** One consumer's grant on a profile (`phis.tax_profile_grants`). */
export type PhisTaxGrant = {
  consumerAddonId: string;
  operations: PhisTaxGrantedOperation[];
  merchantActions: { profileRefresh?: PhisPaymentMerchantActionPolicy };
  grantedAt: string;
};

export type PhisTaxRegistration = {
  id: string;
  jurisdiction: string;
  kind: PhisTaxProviderFeatures["registrations"][number]["kind"];
  taxId: string | null;
  activeFrom: string;
  expiresAt: string | null;
};

/** A change of a rates profile's table, proposed and decided (`phis.tax_rate_changes`). */
export type PhisTaxRateChange = {
  id: string;
  profileKey: string;
  kind: "open" | "replace" | "close";
  state: "proposed" | "confirmed" | "rejected" | "superseded";
  rateId: string | null;
  /** The new row (`open`, `replace`); `null` for `close`. */
  proposal: PhisTaxRateRowDraft | null;
  /** The new row's first day, or the closed row's last. */
  effectiveOn: string;
  sourceKey: string | null;
  sourceAnswer: { date: string; report: PhisTaxRateReport } | null;
  proposedBy: "operator" | "user" | "source";
  proposedByUserId: number | null;
  proposedAt: string;
  decidedBy: "operator" | "user" | null;
  decidedByUserId: number | null;
  decidedAt: string | null;
  reason: string | null;
  openedRateId: string | null;
};

/** Who decides or proposes a change: the operator at the shell, or a person of the Site (Admin or Accountant). */
export type PhisTaxActor = { kind: "operator" } | { kind: "user"; userId: number };

/** One configured rate source in the Site's order (`phis.tax_rate_sources`). */
export type PhisTaxRateSourceRecord = {
  siteId: number;
  key: string;
  providerAddonId: string;
  providerKey: string;
  credentialReferences: Readonly<Record<string, string>>;
  position: number;
  probe: PhisTaxRateSourceProbe | null;
  probedAt: string | null;
};

export type PhisTaxScope = {
  siteId: number;
  siteKey: string;
  consumerAddonId: string;
};

/** Assigned by the dispatcher, job or event runner, never by a request argument (as `PhisPaymentAuthority`). */
export type PhisTaxAuthority =
  | { kind: "request"; operator: boolean; actorUserId: number | null }
  | { kind: "job"; id: string }
  | { kind: "event"; id: string }
  | { kind: "hook" };

export type PhisStoredTaxCalculation = {
  siteId: number;
  consumerAddonId: string;
  profileRevision: number;
  fingerprint: string;
  record: PhisTaxCalculation;
  binding: PhisPaymentProviderBinding | null;
  /** The rates engine's: the row each line took, in the order of the lines. */
  rateIds: (string | null)[] | null;
  taxIdCheckId: string | null;
  evidence: { ipCountry: string | null };
  createdAt: string;
};

export type PhisStoredTaxTransaction = {
  siteId: number;
  consumerAddonId: string;
  reversalMode: "full" | "partial" | null;
  binding: PhisPaymentProviderBinding | null;
  record: PhisTaxTransaction;
};

/** The command an operation sends a tax service, as stored: without the signal, which only a call has. */
export type PhisStoredTaxCommand = PhisTaxProviderCommand extends infer T ? T extends PhisTaxProviderCommand ? Omit<T, "signal"> : never : never;

export type PhisStoredTaxOperation = {
  id: string;
  siteId: number;
  consumerAddonId: string;
  profileKey: string;
  action: "record" | "reverse";
  idempotencyKey: string;
  request: Record<string, unknown>;
  transactionId: string;
  calculationId: string | null;
  reversesId: string | null;
  /** The provider command, and for a reversal Core's split lines (`lines`) whatever the engine. */
  command: { provider: PhisStoredTaxCommand | null; lines: PhisTaxCalculationLine[]; reference: string; postedAt: string; mode: "full" | "partial" | null };
  providerIdempotencyKey: string;
  state: "reserved" | "pending" | "succeeded" | "failed" | "indeterminate";
  errorCode: string | null;
  binding: PhisPaymentProviderBinding | null;
};
