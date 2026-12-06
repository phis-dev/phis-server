import type { PhisAddonServiceFactory } from "@phis/contracts/addon";
import type { PhisTaxProviderContextV1, PhisTaxProviderV1, PhisTaxRateSourceContextV1, PhisTaxRateSourceV1 } from "@phis/contracts/taxes";
import { parsePhiSecretReference } from "../secrets/reference.ts";
import { PhisTaxError } from "./validation.ts";
import type { PhisTaxProfile, PhisTaxRateSourceRecord } from "./types.ts";

type SecretReader = (reference: string) => Promise<string | null>;

/**
 * The nullary credential reader of one tax service profile or rate source: exactly its validated references
 * into its own Add-on's Site secret namespace, as a payment Provider's context is built. `none` is what a
 * reader without references answers -- `{}` for a tax service, `null` for a source that needs none (a public
 * register), as the two contracts say.
 */
function credentialReader(references: Readonly<Record<string, string>>, siteKey: string, addonId: string, readSecret: SecretReader, none: Record<string, string> | null) {
  const entries = Object.entries(references);
  for (const [, reference] of entries) {
    const identity = parsePhiSecretReference(reference);
    if (!identity || identity.siteKey !== siteKey || identity.owner.kind !== "addon" || identity.owner.addonId !== addonId) throw new PhisTaxError("profile_unavailable");
  }
  return async () => {
    if (entries.length === 0) return none === null ? null : Object.freeze({ ...none });
    const credentials: Record<string, string> = {};
    for (const [slot, reference] of entries) {
      const value = await readSecret(reference);
      if (value === null) return null;
      credentials[slot] = value;
    }
    return Object.freeze(credentials);
  };
}

export async function createPhisTaxProvider(factory: PhisAddonServiceFactory, profile: PhisTaxProfile, siteKey: string, readSecret: SecretReader): Promise<PhisTaxProviderV1> {
  if (profile.providerAddonId === null) throw new PhisTaxError("invalid_state", "Core's rates engine is not an Add-on.");
  const context: PhisTaxProviderContextV1 = Object.freeze({
    providerKey: profile.providerKey,
    readCredentials: credentialReader(profile.credentialReferences, siteKey, profile.providerAddonId, readSecret, {}),
  });
  const result = await factory(Object.freeze({ profileKey: profile.key, mode: profile.mode, accountIdentity: profile.accountIdentity }), context);
  if (!result || typeof result !== "object" || !["probe", "calculate", "record", "reverse", "recover"].every(key => typeof (result as Record<string, unknown>)[key] === "function")) {
    throw new PhisTaxError("profile_unavailable", "The tax service's factory answered no tax service.");
  }
  return result as PhisTaxProviderV1;
}

export async function createPhisTaxRateSource(factory: PhisAddonServiceFactory, source: PhisTaxRateSourceRecord, siteKey: string, readSecret: SecretReader): Promise<PhisTaxRateSourceV1> {
  const context: PhisTaxRateSourceContextV1 = Object.freeze({
    providerKey: source.providerKey,
    readCredentials: credentialReader(source.credentialReferences, siteKey, source.providerAddonId, readSecret, null),
  });
  const result = await factory(Object.freeze({ sourceKey: source.key }), context);
  const methods = result as Record<string, unknown> | null;
  if (!methods || typeof methods !== "object" || typeof methods.probe !== "function" || typeof methods.reportRates !== "function"
    || (methods.preset !== undefined && typeof methods.preset !== "function")) {
    throw new PhisTaxError("provider_unavailable", "The rate source's factory answered no rate source.");
  }
  return result as PhisTaxRateSourceV1;
}
