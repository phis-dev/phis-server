import { randomBytes } from "node:crypto";

import type { PoolClient } from "pg";

import { PhisAddonSecretFlag, type PhisAddonManifestV1 } from "@phis/contracts/addon";

import type { PhiSecretEncryptionKey } from "../secrets/crypto.ts";
import { createPhisSecretIfAbsentWithDb, hasPhisSecretsWithDb } from "../../db/server-secrets-store.mts";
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
    // Core makes it itself: it counts as set once generated, so it is not an operator's to report.
    if ((secret.flags & PhisAddonSecretFlag.Generated) !== 0) continue;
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

/** One secret Core generated: which, under which scope, and for which Site. Never the value. */
export type PhisAddonGeneratedSecret = { name: string; scope: "site" | "addon"; siteKey: string | null };

/** 32 random bytes from the operating system, as 64 lowercase hex characters (`PhisAddonSecretFlag.Generated`). */
export function generatePhisAddonSecretValue(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Creates the secrets an Add-on declares as `PhisAddonSecretFlag.Generated` where none is stored, for the
 * Sites named (a `site` secret per Site, an `addon` secret once). Idempotent and race-safe: the insert
 * does nothing where a row exists or appears meanwhile, so an operator's value is never overwritten.
 * Sealed with the current key like `phis secret set`. Returns what was created, by name; the value is
 * neither returned nor logged. The key is asked for only when something is missing, so a host without
 * one is not stopped while everything is stored.
 */
export async function ensurePhisAddonGeneratedSecrets(
  db: Pick<PoolClient, "query">,
  manifest: Pick<PhisAddonManifestV1, "addonId" | "secrets">,
  sites: readonly { id: number; key: string }[],
  key: () => PhiSecretEncryptionKey,
): Promise<PhisAddonGeneratedSecret[]> {
  const owner = { kind: "addon", addonId: manifest.addonId } as const;
  const wanted = (manifest.secrets ?? [])
    .filter((secret) => (secret.flags & PhisAddonSecretFlag.Generated) !== 0)
    .flatMap((secret) => (secret.scope === "addon" ? [null] : sites).map((site) => ({
      secret,
      site,
      reference: buildPhiSecretReference({ owner, siteKey: site ? site.key : null, name: secret.name }),
    })));
  const present = await hasPhisSecretsWithDb(db, wanted.map((entry) => entry.reference));
  const missing = wanted.filter((entry) => !present.has(entry.reference));
  if (missing.length === 0) return [];
  const current = key();
  const created: PhisAddonGeneratedSecret[] = [];
  for (const { secret, site, reference } of missing) {
    const stored = await createPhisSecretIfAbsentWithDb(db, {
      reference, value: generatePhisAddonSecretValue(), key: current, siteId: site ? site.id : null,
    });
    if (stored) created.push({ name: secret.name, scope: secret.scope, siteKey: site ? site.key : null });
  }
  return created;
}
