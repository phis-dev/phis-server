import "server-only";

import {
  PhisAddonSecretFieldFlag,
  phisSecretInstanceFieldName,
  type PhisAddonManifestV1,
  type PhisAddonSecretDescriptor,
  type PhisAddonSecretKind,
  type PhisSecretInstanceRead,
  type PhisSecretInstanceRef,
  type PhisSecretsCapabilityV1,
} from "./contract.ts";
import {
  listPhisSecretInstancesForAddonWithDb,
  readPhisSecretInstanceSealedWithDb,
  setPhisSecretInstanceBindingWithDb,
  touchPhisSecretInstanceReadWithDb,
  type PhisSecretInstanceReader,
} from "@/db/server-secret-instances.mts";
import { getPhisAddonInstalledManifest } from "./installed.ts";
import { getPool } from "@/lib/db";
import { decryptPhiSecret, type PhiSecretKeyring } from "@/lib/secrets/crypto";
import {
  findPhisSecretKind,
  phisSecretInstanceError,
  readPhisSecretInstanceBoundLabel,
  readPhisSecretInstanceId,
} from "@/lib/secrets/instances";
import { buildPhiSecretReference, canPhiSecretOwnerResolve } from "@/lib/secrets/reference";
import { requirePhiSecretKeyring, resolvePhiSecret } from "@/lib/secrets/resolver";

/**
 * Reading the secrets an operator set for one Add-on, and the secret instances it may read.
 *
 * The owner is bound here, and the resolver checks it again. That is not redundancy for its own sake:
 * the binding makes another Add-on's secret unnameable, and the resolver's check catches a Core caller
 * that constructed the wrong owner. The two guard different mistakes.
 *
 * Only what the manifest declares is read (`PhisAddonManifestV1.secrets`): a name and scope it does not
 * state is refused before the store is asked, and a manifest that states none reads none. The operator
 * learns from the manifest what to set, and an Add-on cannot quietly read a secret nobody was told of.
 *
 * Instances (`readInstance` and the rest) are bound to the Site, the Add-on and the kind the caller names:
 * its own instances of a kind its `secretKinds` declares, and those of another Add-on's kind its
 * `secretUses` names that the Site's Admin granted to it. Anything else -- unknown, another Site, another
 * kind, another Add-on, not granted -- is `missing`, one answer after one statement, so an id is no
 * existence oracle. A value that cannot be decrypted throws `unreadable`, never `missing`. Nothing
 * decrypted is cached: each read decrypts again and hands out a frozen object.
 *
 * There is no writer, and there will not be one. An operator sets a secret with `phis secret set` and
 * creates an instance in Core's own form or with `phis secret instance`; a package able to write its own
 * would be a package able to plant one.
 */
export function buildPhisAddonSecretsCapability(input: {
  addonId: string;
  siteId: number;
  siteKey: string;
  manifest: Pick<PhisAddonManifestV1, "secrets" | "secretKinds" | "secretUses">;
  /** The kind `kind` of the installed Add-on `addonId`, as its manifest declares it today; null where there is none. */
  ownerKind: (addonId: string, kind: string) => PhisAddonSecretKind | null;
  /** An unverified hook: it records no binding and releases none. */
  unauthenticated?: boolean;
  /** The root keys; read per call, never kept. */
  keyring?: () => PhiSecretKeyring;
}): PhisSecretsCapabilityV1 {
  const owner = { kind: "addon", addonId: input.addonId } as const;
  const declared: readonly PhisAddonSecretDescriptor[] = input.manifest.secrets ?? [];
  const readKeyring = input.keyring ?? requirePhiSecretKeyring;

  /** Who reads `ref.kind`; a kind the manifest names neither in `secretKinds` nor in `secretUses` throws. */
  const readerOf = (ref: PhisSecretInstanceRef | undefined): PhisSecretInstanceReader => {
    const kind = typeof ref?.kind === "string" ? ref.kind : "";
    const ownsKind = findPhisSecretKind(input.manifest, kind) !== null;
    const usedFrom = (input.manifest.secretUses ?? []).filter((use) => use.kind === kind).map((use) => use.from);
    if (!ownsKind && usedFrom.length === 0) {
      throw phisSecretInstanceError("invalid", `${input.addonId} names kind ${JSON.stringify(kind).slice(0, 60)}, which its manifest declares neither in secretKinds nor in secretUses.`);
    }
    return { siteId: input.siteId, siteKey: input.siteKey, addonId: input.addonId, kind, ownsKind, usedFrom };
  };

  const requireBelievableCaller = (call: string) => {
    if (input.unauthenticated) {
      throw phisSecretInstanceError("forbidden", `${input.addonId} called secrets.${call} from an unverified hook, which changes nothing.`);
    }
  };

  return Object.freeze({
    async read(name, scope = "site") {
      /*
       * Two secrets an operator can set, and the caller names which one it means. `"site"` is bound to
       * this Site by construction: there is no argument through which another Site could be named.
       * `"addon"` is the one set without `--site`, shared by every Site the Add-on runs on. Neither
       * stands in for the other -- a missing Site secret is `null`, so an operator who forgot one Site
       * is told so rather than finding the shared credential used in its place.
       */
      if (scope !== "site" && scope !== "addon") {
        throw new Error(`Secret scope must be "site" or "addon", not ${JSON.stringify(scope)}.`);
      }
      if (!declared.some((secret) => secret.name === name && secret.scope === scope)) {
        throw new Error(`${input.addonId} reads the ${scope} secret ${JSON.stringify(name)}, which its manifest does not declare (secrets).`);
      }
      const reference = buildPhiSecretReference({
        owner,
        siteKey: scope === "site" ? input.siteKey : null,
        name,
      });
      // Null for "not configured" and a throw for "exists but unreadable" -- the resolver's own
      // distinction, kept rather than flattened, because the two need different operator action.
      return resolvePhiSecret(owner, reference);
    },

    async readInstance(ref): Promise<PhisSecretInstanceRead> {
      const reader = readerOf(ref);
      const sealed = await readPhisSecretInstanceSealedWithDb(getPool(), reader, ref?.id);
      if (!sealed) return Object.freeze({ state: "missing" as const });
      if (sealed.withdrawn) return Object.freeze({ state: "withdrawn" as const, version: sealed.version });
      const id = readPhisSecretInstanceId(ref.id)!;
      const kind = input.ownerKind(sealed.addonId, reader.kind);
      if (!kind) {
        // The owner no longer declares the kind: nothing says what the fields are, so there is no set to hand out.
        return Object.freeze({ state: "missing" as const });
      }
      const unreadable = () => phisSecretInstanceError(
        "unreadable",
        `Secret instance ${id} (${reader.kind}, version ${sealed.version}) cannot be decrypted; the operator replaces it or checks the encryption key.`,
      );
      const keyring = readKeyring();
      const fields: Record<string, string> = {};
      for (const field of kind.fields) {
        if ((field.flags & PhisAddonSecretFieldFlag.Public) !== 0) {
          const value = sealed.publicFields[field.name];
          if (typeof value === "string" && value !== "") fields[field.name] = value;
          continue;
        }
        const reference = buildPhiSecretReference({
          owner: { kind: "addon", addonId: sealed.addonId },
          siteKey: input.siteKey,
          name: phisSecretInstanceFieldName(id, field.name),
        });
        const row = sealed.rows.find((candidate) => candidate.reference === reference);
        if (!row) {
          if ((field.flags & PhisAddonSecretFieldFlag.Optional) === 0) throw unreadable();
          continue;
        }
        // The resolver's own guard: the reference is the owner's, and this read acts for it.
        if (!canPhiSecretOwnerResolve({ kind: "addon", addonId: sealed.addonId }, reference)) throw unreadable();
        try {
          fields[field.name] = decryptPhiSecret(
            { ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag, keyVersion: row.keyVersion },
            keyring,
            reference,
          );
        } catch {
          throw unreadable();
        }
      }
      await touchPhisSecretInstanceReadWithDb(getPool(), input.siteId, id);
      return Object.freeze({ state: "active" as const, version: sealed.version, fields: Object.freeze(fields) });
    },

    async listInstances(query) {
      const kind = typeof query?.kind === "string" ? query.kind : null;
      return listPhisSecretInstancesForAddonWithDb(getPool(), {
        siteId: input.siteId,
        addonId: input.addonId,
        ownKinds: (input.manifest.secretKinds ?? []).map((entry) => entry.key),
        uses: input.manifest.secretUses ?? [],
        kind,
      });
    },

    async bindInstance(ref, boundLabel) {
      requireBelievableCaller("bindInstance");
      const reader = readerOf(ref);
      const label = readPhisSecretInstanceBoundLabel(boundLabel);
      if (!(await setPhisSecretInstanceBindingWithDb(getPool(), reader, ref?.id, label))) {
        throw phisSecretInstanceError("not_found", `No secret instance of kind ${reader.kind} with this id that ${input.addonId} can read on this Site.`);
      }
    },

    async releaseInstance(ref) {
      requireBelievableCaller("releaseInstance");
      const reader = readerOf(ref);
      if (!(await setPhisSecretInstanceBindingWithDb(getPool(), reader, ref?.id, null))) {
        throw phisSecretInstanceError("not_found", `No secret instance of kind ${reader.kind} with this id that ${input.addonId} can read on this Site.`);
      }
    },
  } satisfies PhisSecretsCapabilityV1);
}

/**
 * The capability for an installed Add-on outside a request, job or event -- a service provider's
 * context (a media source, support forwarding) -- with its manifest and its owners' kinds read from the
 * installed state.
 */
export function buildPhisInstalledAddonSecretsCapability(input: { addonId: string; siteId: number; siteKey: string }) {
  const installed = getPhisAddonInstalledManifest();
  return buildPhisAddonSecretsCapability({
    ...input,
    manifest: installed[input.addonId]?.manifest ?? {},
    ownerKind: (addonId, kind) => findPhisSecretKind(installed[addonId]?.manifest, kind),
  });
}
