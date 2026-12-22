import "server-only";

import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { buildPhisInstalledAddonSecretsCapability } from "@/lib/addons/secrets-capability";
import { listPhisServiceProviders, resolvePhisServiceProvider } from "@/lib/addons/services";
import { buildPhisAddonSettingsCapability } from "@/lib/addons/settings-capability";

/** One implementation of a service kind, built for one Site. */
export type PhiSiteServiceAdapter<T> = {
  providerKey: string;
  providerId: string;
  adapter: T;
};

/**
 * Builds every installed implementation of a service kind that resolves for this Site, or the one
 * `providerKey` names. One that cannot be built is left out and answered beside the others, for the
 * caller to log.
 */
export async function resolvePhisSiteServiceAdapters<T>(
  serviceKind: string,
  site: { id: number; key: string },
  options: {
    /** What the factory has to answer with to be offered. */
    methods: readonly (keyof T & string)[];
    /** Names the adapter in the error for one that lacks a method. */
    label: string;
    providerKey?: string;
  },
) {
  const targets: PhiSiteServiceAdapter<T>[] = [];
  const unavailable: { providerKey: string; error: unknown }[] = [];
  for (const provider of listPhisServiceProviders(serviceKind)) {
    if (!provider.enabled || !provider.interfaceCurrent) continue;
    // A request that names its provider builds that implementation only.
    if (options.providerKey !== undefined && provider.providerKey !== options.providerKey) continue;
    try {
      const resolved = await resolvePhisServiceProvider(serviceKind, provider.providerKey, { siteId: site.id });
      // The implementation's own configuration on this Site, read the way its hooks and jobs read it.
      const context = {
        providerId: resolved.addonId,
        siteKey: site.key,
        secrets: buildPhisInstalledAddonSecretsCapability({ addonId: resolved.addonId, siteId: site.id, siteKey: site.key }),
        settings: buildPhisAddonSettingsCapability({
          addonId: resolved.addonId,
          siteId: site.id,
          declared: getPhisAddonInstalledManifest()[resolved.addonId]?.manifest.settings ?? [],
        }),
      };
      const adapter = resolved.factory(null, context) as T;
      if (options.methods.some((method) => typeof adapter?.[method] !== "function")) {
        throw new Error(`${resolved.addonId} built something that is not ${options.label}.`);
      }
      targets.push({ providerKey: provider.providerKey, providerId: resolved.addonId, adapter });
    } catch (error) {
      unavailable.push({ providerKey: provider.providerKey, error });
    }
  }
  return { targets, unavailable };
}
