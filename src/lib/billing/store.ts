import "server-only";

import { createHash } from "node:crypto";

import { ensureSiteMediaConfig, ensureSiteMediaSpace, getMediaStorageProfile, isMediaStorageProfileWritable } from "@/db/media-spaces";
import { bookPhisBillingStorage, isPhisBillingNumberShared } from "@/db/billing.mts";
import { createPhisMediaStorageServiceForProfile, resolvePhisMediaStorageConfig } from "@/lib/media-storage";
import { getPool } from "@/lib/db";
import { phisBillingCalendarOf } from "./number-template.ts";

/**
 * Core's private store of billing documents (PAYMENTS.md, billing documents): on the Site's Storage
 * Provider, in a folder of its own inside the Site's folder -- `sites/<site>/billing/<year>/<file>`, a folder per
 * year of the issue in the Site's time zone (`sites` being Core's `storageKeyPrefix`) -- never a Media Space's
 * and never an Add-on's, with no address anybody can reach but `open`'s signed one. The Media library keeps its
 * assets flat in `sites/<site>/` as 32 hex digits (`<uuid>`, `<uuid>.__variants/`, `<uuid>.meta.json`), so
 * `billing` is no asset id; nothing lists or sweeps that folder by prefix (every Media sweep goes by database
 * rows), and the staging prefix is `sites/uploads-temp/<site>/`, a different folder. The bytes are counted and
 * hashed on their way in, against the Site's largest object and the store's own ceiling (`billing_storage`).
 */

export class PhisBillingStoreError extends Error {}

class TooLarge extends Error {}

async function resolveStore(siteId: number, siteKey: string, intent: "read" | "write") {
  const { space } = await ensureSiteMediaSpace(siteId);
  const profile = await getMediaStorageProfile(siteId, space.defaultStorageProfileId);
  if (!profile) throw new PhisBillingStoreError("This Site has no default Storage Profile.");
  if (intent === "write" && !isMediaStorageProfileWritable(profile)) throw new PhisBillingStoreError("This Site's Storage Profile takes no new objects.");
  return createPhisMediaStorageServiceForProfile(profile, siteKey);
}

/** A number that is a file name as it stands, once in lower case: a letter or digit, then letters, digits, `_`, `-` or single dots. */
const PLAIN_NAME = /^[a-z0-9](?:[a-z0-9_-]|\.(?!\.))*$/u;

/**
 * The physical key of a document's file; derived, never given: `<prefix>/<site>/billing/<year>/<name>[.rendered].<ext>`,
 * `<prefix>` Core's `storageKeyPrefix` (`sites`).
 *
 * The name is the document's number in lower case (`re-2026-0001.pdf`), so staff browsing the store find a
 * year's documents sorted by it; lower case and without `..` because that is the key a Storage Provider keeps
 * (the local one folds every key so), and the key Core records is the object's. Where the number is not a file
 * name as it stands (`RE/2026/0001`, a Provider's with spaces) or another document of the Site carries the same
 * one in any case (two series, an issuer's own and a Provider's), its file name is the number made one
 * (`re-2026-0001`) followed by `_<id>`, so no two documents ever share an object; a document without a number,
 * or with one that leaves nothing, is named by its id. `.rendered` marks a file Core rendered, so an issuer's own
 * file attached at the same moment never shares its object; the extension is the file's type's.
 */
export function phisBillingStorageKey(input: {
  siteKey: string; storageKeyPrefix?: string; year: number; documentId: string; number: string | null; numberShared: boolean; rendered: boolean;
  contentType: "application/pdf" | "text/html";
}) {
  const number = (input.number ?? "").toLowerCase();
  const plain = number.replace(/[^a-z0-9._-]+/gu, "-").replace(/\.{2,}/gu, ".").replace(/^[._-]+|[._-]+$/gu, "");
  const id = input.documentId.toLowerCase();
  const name = PLAIN_NAME.test(number) && !input.numberShared ? number : plain ? `${plain}_${id}` : id;
  return `${input.storageKeyPrefix ?? "sites"}/${input.siteKey.toLowerCase()}/billing/${input.year}/${name}${input.rendered ? ".rendered" : ""}.${input.contentType === "text/html" ? "html" : "pdf"}`;
}

/** The key a document's file is stored under (`phisBillingStorageKey`), for the Site's time zone and its other documents. */
export async function phisBillingFileStorageKey(input: {
  siteId: number; siteKey: string; timeZone: string; document: { id: string; number: string | null; issuedAt: string };
  rendered: boolean; contentType: "application/pdf" | "text/html";
}) {
  const { document } = input;
  return phisBillingStorageKey({
    siteKey: input.siteKey, storageKeyPrefix: resolvePhisMediaStorageConfig().storageKeyPrefix,
    year: phisBillingCalendarOf(new Date(document.issuedAt), input.timeZone).year, documentId: document.id, number: document.number,
    numberShared: document.number !== null && await isPhisBillingNumberShared(getPool(), input.siteId, document.number, document.id),
    rendered: input.rendered, contentType: input.contentType,
  });
}

/**
 * Streams a file into the store, hashing and counting it, and books it. `declared` (an issuer's attached
 * PDF) must match what arrives in size and digest; without it (a Provider's file) the bytes are what they
 * are, up to the Site's largest object. Answers what was stored; on any refusal nothing stays behind.
 */
export async function putPhisBillingFile(input: {
  siteId: number; siteKey: string; storageKey: string; contentType: "application/pdf" | "text/html"; body: ReadableStream<Uint8Array>;
  declared: { byteSize: number; sha256: string } | null;
}): Promise<{ byteSize: number; sha256: string }> {
  const maxBytes = (await ensureSiteMediaConfig(input.siteId)).maxObjectBytes;
  if (input.declared && (!Number.isInteger(input.declared.byteSize) || input.declared.byteSize <= 0 || input.declared.byteSize > maxBytes
    || !/^[0-9a-f]{64}$/u.test(input.declared.sha256))) {
    throw new PhisBillingStoreError(`A file states a size from 1 to ${maxBytes} bytes and a lowercase sha256.`);
  }
  const limit = input.declared?.byteSize ?? maxBytes;
  if (input.declared && await bookPhisBillingStorage(getPool(), input.siteId, input.declared.byteSize, 1) === "over-quota") {
    throw new PhisBillingStoreError("This Site's billing store is full.");
  }
  const hash = createHash("sha256");
  let seen = 0;
  const counted = input.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > limit) throw new TooLarge();
      hash.update(chunk);
      controller.enqueue(chunk);
    },
  }));
  const service = await resolveStore(input.siteId, input.siteKey, "write");
  const giveBack = () => input.declared ? bookPhisBillingStorage(getPool(), input.siteId, -input.declared.byteSize, -1).catch(() => {}) : Promise.resolve();
  try {
    const head = await service.putObjectStream({ storageKey: input.storageKey, body: counted, contentType: input.contentType });
    const sha256 = hash.digest("hex");
    if (head.byteSize !== seen || seen === 0 || (input.declared && (seen !== input.declared.byteSize || sha256 !== input.declared.sha256))) {
      throw new PhisBillingStoreError(input.declared ? "The file is not the one declared: its size or digest differs." : "The file arrived empty or incomplete.");
    }
    if (!input.declared && await bookPhisBillingStorage(getPool(), input.siteId, seen, 1) === "over-quota") {
      throw new PhisBillingStoreError("This Site's billing store is full.");
    }
    return { byteSize: seen, sha256 };
  } catch (error) {
    await service.deleteObject(input.storageKey).catch(() => {});
    await giveBack();
    if (error instanceof TooLarge) throw new PhisBillingStoreError(`The file is larger than ${limit} bytes.`);
    throw error;
  }
}

/** The stored bytes of a document's file; `null` where the store does not have them. */
export async function readPhisBillingFile(siteId: number, siteKey: string, storageKey: string) {
  const service = await resolveStore(siteId, siteKey, "read");
  return service.getObjectStream(storageKey);
}

/** Removes a document's file and gives its booking back. */
export async function deletePhisBillingFile(siteId: number, siteKey: string, storageKey: string, byteSize: number) {
  const service = await resolveStore(siteId, siteKey, "read");
  await service.deleteObject(storageKey);
  await bookPhisBillingStorage(getPool(), siteId, -byteSize, -1).catch(() => {});
}
