import type { Pool } from "pg";

import {
  PhisCdnAdminWithdrawResultFlags,
  PhisCdnCheckObjectFlags,
  PhisCdnCheckReportFlags,
  PhisCdnFileOrigin,
} from "@phis/contracts/addon";
import type {
  PhisCdnCheckReportV1,
  PhisCdnWithdrawRequestV1,
  PhisCdnWithdrawResultV1,
} from "@phis/contracts/addon";

import { changeMediaSpaceUsedBytesWithDb, readSiteMediaSpaceIdWithDb } from "../db/media-space-quota.mts";
import {
  insertSiteCdnFile,
  listSiteCdnFiles,
  markSiteCdnFileDeleted,
  readOpenSiteCdnUpload,
  readSiteCdnFile,
  withdrawSiteCdnFile,
} from "../db/site-cdn.mts";
import {
  explainPhisCdnKeyRefusal,
  isPhisCdnFileLinked,
  PhisCdnFileFlags,
  readPhisCdnKey,
  resolvePhisCdnContentType,
  type PhisCdnFileRow,
} from "./cdn-core.ts";
import { hashPhisCdnObject, phisCdnBucketOf, type PhisCdnTarget } from "./cdn-publish.mts";
import { withPoolTransaction } from "./db-transaction.ts";

/*
 * What happens to the catalogue after a file is in it, for `phis cdn` and the CDN page alike: withdraw,
 * delete, and the bucket check with its adoption. Loadable by the CLI, as `cdn-publish.mts` is.
 */

export class PhisCdnUnknownFileError extends Error {
  constructor(key: string, siteKey: string) {
    super(`${key} is not published on ${siteKey}.`);
    this.name = "PhisCdnUnknownFileError";
  }
}

/**
 * Withdraws a file -- a copy or a link -- and, with `remove`, deletes it: a copy's bytes leave the bucket
 * and the Site Space, a link keeps its entry. The key stays taken either way. `flags` carries
 * `AlreadyWithdrawn` where the file was withdrawn before this call.
 */
export async function withdrawPhisCdnFile(pool: Pool, target: PhisCdnTarget, key: string, options: {
  remove: boolean;
  /** What a storage that does not delete the bytes is thrown as; its own error where unstated. */
  storageError?: (error: unknown) => Error;
}) {
  const row = await readSiteCdnFile(pool, target.siteId, key, { includeWithdrawn: true });
  if (!row) throw new PhisCdnUnknownFileError(key, target.siteKey);
  const withdrawn = await withdrawSiteCdnFile(pool, target.siteId, key, { removalAsked: options.remove });
  let deleted = false;
  if (options.remove && (row.flags & PhisCdnFileFlags.Deleted) === 0) {
    // The bytes first, from the bucket that holds them: a file is never marked deleted while its bytes are still served.
    if (!isPhisCdnFileLinked(row)) {
      try {
        await phisCdnBucketOf(target, row.flags).storage.deleteObject(key);
      } catch (error) {
        throw options.storageError?.(error) ?? error;
      }
    }
    deleted = await withPoolTransaction(pool, async (client) => {
      const marked = await markSiteCdnFileDeleted(client, target.siteId, key);
      if (marked && marked.storedBytes > 0) {
        const spaceId = await readSiteMediaSpaceIdWithDb(client, target.siteId);
        if (spaceId !== null) await changeMediaSpaceUsedBytesWithDb(client, { spaceId, delta: -marked.storedBytes });
      }
      return marked !== null;
    });
  }
  const after = (await readSiteCdnFile(pool, target.siteId, key, { includeWithdrawn: true }))!;
  return {
    row: after,
    flags: withdrawn ? 0 : PhisCdnAdminWithdrawResultFlags.AlreadyWithdrawn,
    deleted,
  };
}

class PhisCdnBytesKeptError extends Error {}

/**
 * `cdn-publish:v1.withdraw`: one file the Add-on imported, linked or put itself, withdrawn and its bytes
 * deleted, as `phis cdn withdraw --delete` does. A file of another origin is `not-yours`, and so is one
 * withdrawn without its bytes being asked to go (`RemovalAsked`). `already`: it was
 * withdrawn and its bytes gone before this call (a withdrawn link has none), and nothing changed. A storage
 * that does not delete, or a private bucket that is not attached, leaves it withdrawn; asking again
 * finishes it.
 */
export async function withdrawPhisAddonCdnFile(
  pool: Pool,
  target: PhisCdnTarget | null,
  request: PhisCdnWithdrawRequestV1,
  addonId: string,
): Promise<PhisCdnWithdrawResultV1> {
  if (typeof request?.key !== "string") throw new TypeError("cdn-publish: `key` must be a string.");
  const { key } = request;
  if (!target) return { ok: false, refusal: "not-configured", message: "This Site has no CDN." };
  const row = await readSiteCdnFile(pool, target.siteId, key, { includeWithdrawn: true });
  if (!row) return { ok: false, refusal: "not-found", message: `${key} is not in the Site's CDN catalogue.` };
  if (row.origin !== PhisCdnFileOrigin.Addon || row.origin_addon_id !== addonId) {
    return { ok: false, refusal: "not-yours", message: `${key} has another origin; ${addonId} withdraws only files it published itself.` };
  }
  if ((row.flags & PhisCdnFileFlags.Deleted) !== 0
    || (isPhisCdnFileLinked(row) && (row.flags & PhisCdnFileFlags.Withdrawn) !== 0)) {
    return { ok: true, already: true };
  }
  // Withdrawn and nobody asked for the bytes to go: the operator kept them, and that stands.
  if ((row.flags & PhisCdnFileFlags.Withdrawn) !== 0 && (row.flags & PhisCdnFileFlags.RemovalAsked) === 0) {
    return { ok: false, refusal: "not-yours", message: `${key} was withdrawn and its bytes kept; ${addonId} can no longer remove it.` };
  }
  try {
    await withdrawPhisCdnFile(pool, target, key, {
      remove: true,
      storageError: (error) => new PhisCdnBytesKeptError(error instanceof Error ? error.message : String(error)),
    });
  } catch (error) {
    if (!(error instanceof PhisCdnBytesKeptError)) throw error;
    return { ok: false, refusal: "storage-failed", message: `${key} is withdrawn, but its bytes were not removed: ${error.message}` };
  }
  return { ok: true, already: false };
}

/** An object of an open upload is not yet compared and recorded; its upload does both. */
const OPEN_UPLOAD_REASON = "an upload of the key is open";

/** Why an object in the bucket cannot be adopted, or its content type where it can. */
function readAdoptable(storageKey: string, storedType: string | null | undefined) {
  const parts = readPhisCdnKey(storageKey);
  if (!parts) return { parts: null, contentType: null, reason: "not <name>/<version>/<file>" };
  const refusal = explainPhisCdnKeyRefusal(parts.name, parts.version, parts.fileName);
  if (refusal) return { parts: null, contentType: null, reason: refusal };
  try {
    return { parts, contentType: resolvePhisCdnContentType(parts.fileName, storedType), reason: null };
  } catch (error) {
    return { parts: null, contentType: null, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The buckets against the catalogue's copies: what lies there unrecorded (and whether it can be adopted),
 * what is offered and gone, and sizes that disagree. The public bucket is held against the public copies and
 * the private bucket, where there is one, against the Private ones; an object in the wrong one is unrecorded
 * there and its file missing from the right one. Links are not checked: their bytes are elsewhere.
 */
export async function checkPhisCdnBucket(pool: Pool, target: PhisCdnTarget): Promise<PhisCdnCheckReportV1> {
  const publicSide = await checkOneBucket(pool, target, "public");
  if (!target.private) return publicSide;
  const privateSide = await checkOneBucket(pool, target, "private");
  const unrecorded = [...publicSide.unrecorded, ...privateSide.unrecorded];
  const missing = [...publicSide.missing, ...privateSide.missing];
  const sizeMismatch = [...publicSide.sizeMismatch, ...privateSide.sizeMismatch];
  const consistent = unrecorded.length === 0 && missing.length === 0 && sizeMismatch.length === 0;
  return {
    flags: consistent ? PhisCdnCheckReportFlags.Consistent : 0,
    objects: publicSide.objects + privateSide.objects,
    recorded: publicSide.recorded + privateSide.recorded,
    unrecorded,
    missing,
    sizeMismatch,
  };
}

async function checkOneBucket(pool: Pool, target: PhisCdnTarget, side: "public" | "private"): Promise<PhisCdnCheckReportV1> {
  const bucket = side === "private" ? target.private! : target;
  const objects = await bucket.storage.listPrefix("");
  const rows = await listSiteCdnFiles(pool, target.siteId, { includeWithdrawn: true, all: true, copiesOnly: true, access: side });
  const links = new Set((await listSiteCdnFiles(pool, target.siteId, { includeWithdrawn: true, all: true }))
    .filter(isPhisCdnFileLinked).map((row) => row.object_key));
  const elsewhere = new Set((await listSiteCdnFiles(pool, target.siteId, {
    includeWithdrawn: true, all: true, copiesOnly: true, access: side === "private" ? "public" : "private",
  })).map((row) => row.object_key));
  const byKey = new Map<string, PhisCdnFileRow>(rows.map((row) => [row.object_key, row]));
  const inBucket = new Set(objects.map((object) => object.storageKey));

  const unrecorded: PhisCdnCheckReportV1["unrecorded"] = [];
  const sizeMismatch: PhisCdnCheckReportV1["sizeMismatch"] = [];
  for (const object of objects) {
    if (elsewhere.has(object.storageKey)) {
      unrecorded.push({
        key: object.storageKey,
        sizeBytes: object.byteSize,
        flags: 0,
        reason: side === "private" ? "the key is a public file's, whose bytes belong in the public bucket" : "the key is a Private file's, whose bytes belong in the private bucket",
      });
      continue;
    }
    if (side === "private") {
      // Adopting makes a public file; nothing in the private bucket is adopted, since what it would require is nobody's guess.
      if (!byKey.has(object.storageKey)) {
        unrecorded.push({ key: object.storageKey, sizeBytes: object.byteSize, flags: 0, reason: "in the private bucket: adopt takes public files only" });
        continue;
      }
    }
    const row = byKey.get(object.storageKey);
    if (row) {
      if ((row.flags & PhisCdnFileFlags.Deleted) !== 0) {
        unrecorded.push({ key: object.storageKey, sizeBytes: object.byteSize, flags: 0, reason: "the key belongs to a deleted file" });
      } else if (Number(row.size_bytes) !== object.byteSize) {
        sizeMismatch.push({ key: object.storageKey, recorded: Number(row.size_bytes), stored: object.byteSize });
      }
      continue;
    }
    if (links.has(object.storageKey)) {
      unrecorded.push({ key: object.storageKey, sizeBytes: object.byteSize, flags: 0, reason: "the key is recorded as a link" });
      continue;
    }
    const reason = await readOpenSiteCdnUpload(pool, target.siteId, object.storageKey)
      ? OPEN_UPLOAD_REASON
      : readAdoptable(object.storageKey, object.contentType).reason;
    unrecorded.push({
      key: object.storageKey,
      sizeBytes: object.byteSize,
      flags: reason === null ? PhisCdnCheckObjectFlags.Adoptable : 0,
      reason,
    });
  }
  // A withdrawn file whose bytes are gone is what a delete leaves; only an offered one is missing.
  const missing = rows
    .filter((row) => (row.flags & PhisCdnFileFlags.Withdrawn) === 0 && !inBucket.has(row.object_key))
    .map((row) => row.object_key);
  const consistent = unrecorded.length === 0 && missing.length === 0 && sizeMismatch.length === 0;
  return {
    flags: consistent ? PhisCdnCheckReportFlags.Consistent : 0,
    objects: objects.length,
    // A deleted file stays in the catalogue for its key, but its bytes are meant to be gone.
    recorded: rows.filter((row) => (row.flags & PhisCdnFileFlags.Deleted) === 0).length,
    unrecorded,
    missing,
    sizeMismatch,
  };
}

/**
 * Takes objects the catalogue does not hold into it, with origin `cli` as `phis cdn check --adopt` does:
 * each hashed once from the bucket and counted in the Site Space, since the bytes are stored already.
 */
export async function adoptPhisCdnObjects(pool: Pool, target: PhisCdnTarget, keys: readonly string[]) {
  const adopted: string[] = [];
  const refused: { key: string; reason: string }[] = [];
  for (const key of keys) {
    if (await readSiteCdnFile(pool, target.siteId, key, { includeWithdrawn: true })) {
      refused.push({ key, reason: "the key is in the catalogue already" });
      continue;
    }
    if (await readOpenSiteCdnUpload(pool, target.siteId, key)) {
      refused.push({ key, reason: OPEN_UPLOAD_REASON });
      continue;
    }
    const head = await target.storage.headObject(key);
    if (!head) {
      refused.push({ key, reason: "no object lies at the key" });
      continue;
    }
    const { parts, contentType, reason } = readAdoptable(key, head.contentType);
    if (!parts || !contentType) {
      refused.push({ key, reason: reason ?? "not adoptable" });
      continue;
    }
    const digest = await hashPhisCdnObject(target.storage, key, { sizeBytes: head.byteSize });
    if (!digest || digest.bytes !== head.byteSize) {
      refused.push({ key, reason: "the object could not be read whole" });
      continue;
    }
    const recorded = await withPoolTransaction(pool, async (client) => {
      const inserted = await insertSiteCdnFile(client, {
        siteId: target.siteId,
        key: parts.key,
        name: parts.name,
        version: parts.version,
        fileName: parts.fileName,
        sizeBytes: head.byteSize,
        sha256: digest.sha256,
        contentType,
        flags: 0,
        origin: { origin: PhisCdnFileOrigin.Cli, addonId: null, actorUserId: null, sourceUrl: null },
      });
      if (inserted) {
        const spaceId = await readSiteMediaSpaceIdWithDb(client, target.siteId);
        if (spaceId !== null) await changeMediaSpaceUsedBytesWithDb(client, { spaceId, delta: head.byteSize });
      }
      return inserted;
    });
    if (recorded) adopted.push(key);
    else refused.push({ key, reason: "the key was recorded at the same time" });
  }
  return { adopted, refused };
}
