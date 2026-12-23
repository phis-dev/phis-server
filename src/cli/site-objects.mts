import { rm } from "node:fs/promises";
import path from "node:path";

import type { Pool } from "pg";

import { PHI_LOCAL_MEDIA_STORAGE_PROVIDER_ID } from "@phis/contracts/addon";

import type { PhisSiteStoredObjects, PhisSiteStoredUpload } from "../db/cli-site-objects.mts";
import { formatPhisSiteDeletionBlockers, readPhisSiteDeletionBlockers } from "../db/cli-sites.mts";
import { readPhisSweptStorageProfile } from "../db/server-addon-asset-sweep.mts";
import { withdrawPhisCdnFile } from "../lib/cdn-catalogue.mts";
import { PhisCdnUploadStatusCode } from "../lib/cdn-core.ts";
import { abortPhisCdnUpload, type PhisCdnTarget } from "../lib/cdn-publish.mts";
import { readPhisAddonStorageSites, removePhisAddonStorage } from "./storage-purge.mts";

/*
 * Removing the stored objects of a Site that is about to be removed (`phis site del --force`), through the
 * paths that remove them one by one. What there is to remove is read in `db/cli-site-objects.mts`.
 */

type StorageAdapter = {
  listPrefix(prefix: string): Promise<{ storageKey: string }[]>;
  deleteObject(storageKey: string): Promise<boolean>;
  completeUpload(input: { storageKey: string; completion?: unknown }): Promise<unknown>;
};

export type PhisSiteObjectRemovalDeps = {
  pool: Pool;
  siteId: number;
  siteKey: string;
  /** The root a Local Profile that names none stores under. */
  localRootDir: string;
  /** The Provider of a Profile that is not Local; null where it cannot be built. */
  openAdapter(providerId: string, config: Record<string, unknown>, secretReference: string | null): Promise<StorageAdapter | null>;
  openCdnTarget(): Promise<PhisCdnTarget | null>;
};

/** Core's Local store, reached through the filesystem: its adapter is one a CLI process cannot load. */
function localAdapter(rootDir: string): StorageAdapter {
  const root = path.resolve(rootDir);
  const deleteObject = async (storageKey: string) => {
    const file = path.resolve(root, storageKey);
    if (!file.startsWith(`${root}${path.sep}`)) throw new Error(`${storageKey} does not lie under ${root}.`);
    await rm(file, { force: true });
    await rm(`${file}.meta.json`, { force: true });
    return true;
  };
  // The Local store assembles nothing from parts, so an upload of it is only ever an object. Nor is it
  // listed here: an Add-on's directory is removed whole (`removePhisAddonStorage`).
  return { listPrefix: async () => [], deleteObject, completeUpload: ({ storageKey }) => deleteObject(storageKey) };
}

/**
 * Removes what the Site's rows name in its storages. Answers what could not be removed, each in one line,
 * and never throws for a single object: the caller keeps the Site while anything is left, so that the rows
 * still name it and the command can be run again. Removes nothing where the Site's row could not be removed.
 */
export async function removePhisSiteStoredObjects(
  deps: PhisSiteObjectRemovalDeps,
  objects: PhisSiteStoredObjects,
): Promise<string[]> {
  const blockers = await readPhisSiteDeletionBlockers(deps.pool, deps.siteId);
  if (blockers.length > 0) return formatPhisSiteDeletionBlockers(blockers);
  const failures: string[] = [];
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const adapters = new Map<number, Promise<StorageAdapter>>();
  const adapterOf = (profileId: number) => {
    let adapter = adapters.get(profileId);
    if (!adapter) {
      adapter = (async () => {
        const profile = await readPhisSweptStorageProfile(deps.pool, deps.siteId, profileId);
        if (!profile) throw new Error(`Storage Profile #${profileId} is gone.`);
        if (profile.providerId === PHI_LOCAL_MEDIA_STORAGE_PROVIDER_ID) {
          const rootDir = typeof profile.config.rootDir === "string" ? profile.config.rootDir.trim() : "";
          return localAdapter(rootDir || deps.localRootDir);
        }
        const opened = await deps.openAdapter(profile.providerId, profile.config, profile.secretReference);
        if (!opened) throw new Error(`The Provider of Storage Profile #${profileId} cannot be built.`);
        return opened;
      })();
      adapters.set(profileId, adapter);
    }
    return adapter;
  };

  const { assets, variants, fontSubsets, pendingRemovals, uploads } = objects.media;
  for (const object of [...variants, ...fontSubsets, ...assets, ...pendingRemovals]) {
    try {
      await (await adapterOf(object.storageProfileId)).deleteObject(object.storageKey);
    } catch (error) {
      failures.push(`${object.storageKey}: ${reason(error)}`);
    }
  }
  for (const upload of uploads) {
    try {
      await discardUpload(await adapterOf(upload.storageProfileId), upload);
    } catch (error) {
      failures.push(`${upload.storageKey}: ${reason(error)}`);
    }
  }

  // Every store the Site has one for, whatever Core has booked in it: the count can have drifted.
  for (const { addonId } of objects.addonStores) {
    try {
      const site = (await readPhisAddonStorageSites(deps.pool, addonId)).find((entry) => entry.siteId === deps.siteId);
      // Without a Site Space nothing was ever written.
      if (!site) continue;
      const rootDir = typeof site.config.rootDir === "string" ? site.config.rootDir.trim() : "";
      const removal = await removePhisAddonStorage(
        { ...site, config: { ...site.config, rootDir: rootDir || deps.localRootDir } },
        addonId,
        (entry) => deps.openAdapter(entry.providerId, entry.config, entry.secretReference),
      );
      if (removal.error) failures.push(`Add-on ${addonId}: ${removal.error}`);
    } catch (error) {
      failures.push(`Add-on ${addonId}: ${reason(error)}`);
    }
  }

  if (objects.cdnFileKeys.length === 0 && objects.cdnUploads.length === 0) return failures;
  let target: PhisCdnTarget | null;
  try {
    target = await deps.openCdnTarget();
    if (!target) throw new Error("its Storage Profile cannot be opened.");
  } catch (error) {
    failures.push(`CDN: ${reason(error)}`);
    return failures;
  }
  // Uploads first: ending one also removes the object it left at a key that was never recorded.
  for (const upload of objects.cdnUploads) {
    try {
      await abortPhisCdnUpload(deps.pool, target, upload, PhisCdnUploadStatusCode.Aborted, {
        code: "site-removed", message: "The Site was removed.",
      });
    } catch (error) {
      failures.push(`CDN ${upload.key}: ${reason(error)}`);
    }
  }
  for (const key of objects.cdnFileKeys) {
    try {
      await withdrawPhisCdnFile(deps.pool, target, key, { remove: true });
    } catch (error) {
      failures.push(`CDN ${key}: ${reason(error)}`);
    }
  }
  return failures;
}

/** A multipart upload has parts and no object yet: completing it with none is how the contract aborts it. */
async function discardUpload(adapter: StorageAdapter, upload: PhisSiteStoredUpload) {
  const uploadId = upload.providerUploadId?.trim();
  if (uploadId) {
    try {
      await adapter.completeUpload({ storageKey: upload.storageKey, completion: { uploadId, parts: [] } });
    } catch (error) {
      // S3 answers this where the upload is gone already: an earlier run ended it, or the bucket's
      // lifecycle rule did. Its session row is still there, so it is asked again.
      if ((error as { name?: string })?.name !== "NoSuchUpload") throw error;
    }
    return;
  }
  await adapter.deleteObject(upload.storageKey);
}
