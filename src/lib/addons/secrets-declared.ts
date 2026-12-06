import type { PoolClient } from "pg";

import { PhisAddonSecretFlag, type PhisAddonManifestV1 } from "@phis/contracts/addon";

import { hasPhisSecretsWithDb } from "../../db/server-secrets-store.mts";
import { buildPhiSecretReference } from "../secrets/reference.ts";

/** One required secret an operator has not set: which, under which scope, and for which Site. */
export type PhisAddonMissingSecret = {
  name: string;
  scope: "site" | "addon";
  /** The Site it is missing for; `null` for an `addon` secret, which every Site shares. */
  siteKey: string | null;
  description: string;
};

/**
 * The required secrets of one Add-on that are not set (`PhisAddonSecretFlag.Required`), for the Sites
 * named: a `site` secret per Site, an `addon` secret once. Reported where the Add-on is checked and where
 * it is enabled for a Site (`phis addon check`, `phis addon site --enable`), rather than found as `null`
 * at the first call. Whether a secret exists is asked without decrypting it, in one query.
 */
export async function findPhisAddonMissingSecrets(
  db: Pick<PoolClient, "query">,
  manifest: Pick<PhisAddonManifestV1, "addonId" | "secrets">,
  siteKeys: readonly string[],
): Promise<PhisAddonMissingSecret[]> {
  const owner = { kind: "addon", addonId: manifest.addonId } as const;
  const wanted: (PhisAddonMissingSecret & { reference: string })[] = [];
  for (const secret of manifest.secrets ?? []) {
    if ((secret.flags & PhisAddonSecretFlag.Required) === 0) continue;
    const keys = secret.scope === "addon" ? [null] : siteKeys;
    for (const siteKey of keys) {
      wanted.push({
        name: secret.name, scope: secret.scope, siteKey, description: secret.description,
        reference: buildPhiSecretReference({ owner, siteKey, name: secret.name }),
      });
    }
  }
  if (wanted.length === 0) return [];
  const present = await hasPhisSecretsWithDb(db, wanted.map((entry) => entry.reference));
  return wanted.filter((entry) => !present.has(entry.reference)).map(({ reference: _reference, ...entry }) => entry);
}
