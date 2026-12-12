import "server-only";

import {
  deletePhisSecret,
  hasPhisSecrets,
  writePhisSecret,
} from "@/db/server-secrets";
import { buildPhiAuthSecretReference } from "@/lib/secrets/reference";
import { requirePhiSecretKeyring, resolvePhiSecret } from "@/lib/secrets/resolver";

/**
 * Where an authentication provider's client secret is kept.
 *
 * It used to be kept in `config/phis-runtime.json`, written there at runtime by an admin request. That
 * is a file a second instance does not share and cannot be handed without copying, so every provider an
 * operator configured lived on exactly one host. It is now a row like every other secret, encrypted
 * under the root key that stays in each instance's configuration.
 *
 * Nothing here decrypts. Reading goes through the resolver, so the backend register stays the only
 * thing that knows where a secret actually lives.
 */

const OWNER = { kind: "core" } as const;

/** The reference builder lives with the reference grammar, because `phis-cli` needs it too. */
export const buildSiteAuthSecretReference = buildPhiAuthSecretReference;

export async function writeSiteAuthSecret(reference: string, value: string, siteId: number) {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error("Authentication provider secret cannot be empty.");
  }
  await writePhisSecret({
    reference,
    value: normalized,
    key: requirePhiSecretKeyring().current,
    siteId,
  });
}

export function deleteSiteAuthSecret(reference: string) {
  return deletePhisSecret(reference);
}

/**
 * Whether a provider is configured, which is a different question from what its secret is.
 *
 * The public Auth manifest asks only this, so it never decrypts anything.
 */
export function hasSiteAuthSecrets(references: (string | null)[]) {
  return hasPhisSecrets(references.filter((reference): reference is string => Boolean(reference)));
}

export async function readSiteAuthSecret(reference: string | null) {
  if (!reference) {
    return null;
  }
  const value = await resolvePhiSecret(OWNER, reference);
  return value?.trim() || null;
}
