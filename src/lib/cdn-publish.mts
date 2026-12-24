import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Readable, Transform } from "node:stream";

import type { Pool, PoolClient } from "pg";

import {
  PHIS_CDN_FILE_ARCH_MASK,
  PHIS_CDN_FILE_OS_MASK,
  PHIS_CDN_FILE_FLAG_MASK,
  PHIS_CDN_PUT_MAX_BYTES,
  PHIS_CDN_REQUIRES_MAX,
  PhisCdnFileFlag,
  PhisCdnFileOrigin,
  PhisCdnPublishResultFlags,
  resolvePhiMediaUploadPartCount,
  resolvePhiMediaUploadPartSizeBytes,
} from "@phis/contracts/addon";
import type {
  PhiMediaUploadPlan,
  PhisCdnFileV1,
  PhisCdnImportRefusalV1,
  PhisCdnImportRequestV1,
  PhisCdnImportResultV1,
  PhisCdnLinkRefusalV1,
  PhisCdnLinkRequestV1,
  PhisCdnLinkResultV1,
  PhisCdnPutRefusalV1,
  PhisCdnPutRequestV1,
  PhisCdnPutResultV1,
  PhisCdnUploadInitV1,
  PhisMediaObjectHead,
  PhisMediaStorageAdapter,
} from "@phis/contracts/addon";

import {
  changeMediaSpaceUsedBytesWithDb,
  commitMediaSpaceReservationWithDb,
  holdMediaSpaceBytesWithDb,
  readSiteMediaSpaceIdWithDb,
  releaseMediaSpaceReservationWithDb,
  reserveMediaSpaceQuotaWithDb,
} from "../db/media-space-quota.mts";
import {
  beatSiteCdnUploadHashing,
  claimSiteCdnImport,
  claimStaleSiteCdnUploadHashing,
  countSiteCdnUploadMaintenance,
  endSiteCdnUpload,
  forgetEndedSiteCdnUploads,
  insertSiteCdnFile,
  insertSiteCdnUpload,
  isSiteCdnNameHeldByOthers,
  listExpiredSiteCdnUploads,
  moveSiteCdnLinkSource,
  parkSiteCdnImport,
  readOpenSiteCdnUpload,
  readSiteCdnFile,
  readSiteCdnRequiredProducts,
  renewSiteCdnUpload,
  setSiteCdnUploadProviderId,
  startSiteCdnUploadHashing,
  type SiteCdnFileOriginInput,
  type SiteCdnProfileRecord,
  type SiteCdnRecord,
  type SiteCdnUploadRecord,
} from "../db/site-cdn.mts";
import {
  encodePhisCdnPlatformFlags,
  explainPhisCdnKeyRefusal,
  isPhisCdnFileLinked,
  isPhisCdnPlatform,
  PhisCdnFileFlags,
  PhisCdnUploadStatusCode,
  presentPhisCdnFile,
  resolvePhisCdnContentType,
  type PhisCdnFileRow,
  type PhisCdnKeyParts,
} from "./cdn-core.ts";
import { isPhisProductId } from "./addons/product-draft.ts";
import { PhiMediaStorageProfileFlags } from "./constants/media.ts";
import { withPoolTransaction } from "./db-transaction.ts";
import {
  buildPhisCdnImportPolicy,
  explainPhisOutboundUrlRefusal,
  fetchPhisOutbound,
  isPhisOutboundHtml,
  PhisOutboundFetchError,
  type PhisOutboundFailure,
  type PhisOutboundOptions,
} from "./outbound-fetch.ts";

/*
 * The one pipeline every file takes into a Site's CDN: the operator's `phis cdn publish`, a Maintainer's
 * upload on the CDN page (`/api/site/admin/cdn/uploads`), and an Add-on's import, link or put through
 * `cdn-publish:v1`. Each road moves the bytes its own way -- ranges of a file on disk, parts relayed from
 * a browser, a source Core fetches -- and every one of them goes through the same checks, the same
 * upload plans of the Provider, and the same write of the catalogue row, its origin and the Site Space's
 * bytes in one transaction.
 *
 * Loadable by the CLI as well as the Server: relative imports, no `server-only`, the storage and the pool
 * handed in. See GROUPS_AND_STORAGE.md, "A Site's CDN".
 */

/** What the pipeline calls on the CDN's storage. */
export type PhisCdnStorage = Pick<
  PhisMediaStorageAdapter,
  | "createUploadPlan" | "resumeUploadPlan" | "completeUpload" | "headObject" | "getObjectStream" | "getObjectRangeStream"
  | "deleteObject" | "listPrefix"
>;

/** One bucket of a CDN: its Profile and the storage behind it. */
export type PhisCdnBucket = {
  profile: SiteCdnProfileRecord;
  storage: PhisCdnStorage;
};

/**
 * One Site's CDN, opened: the catalogue's Site, its public Profile and the storage behind it, and the private
 * bucket where the CDN has one (`phis cdn attach --private-profile`). A key is unique across both: the
 * catalogue holds it once, and its `Private` bit says which bucket holds the bytes.
 */
export type PhisCdnTarget = PhisCdnBucket & {
  siteId: number;
  siteKey: string;
  cdn: SiteCdnRecord;
  /** The bucket of Private files; null where the CDN has none. */
  private: PhisCdnBucket | null;
};

/**
 * The bucket that holds a file of these state bits: the private one for a Private file, else the public
 * one. A Private file on a CDN without a private bucket is `private-not-configured`.
 */
export function phisCdnBucketOf(target: PhisCdnTarget, fileFlags: number): PhisCdnBucket {
  if ((fileFlags & PhisCdnFileFlags.Private) === 0) return target;
  if (!target.private || !target.cdn.signingSecretReference) {
    throw new PhisCdnPublishRefusal(
      "private-not-configured",
      `The CDN of ${target.siteKey} has no private bucket and no signing secret. Attach one: phis cdn attach --private-profile <key>.`,
    );
  }
  return target.private;
}

/** Why a file was not taken. The import refusals, and two the CDN page answers on its own. */
export type PhisCdnPublishRefusalCode =
  | PhisCdnImportRefusalV1
  /** An object lies at the key in the bucket that the catalogue does not hold (check, then adopt). */
  | "object-present"
  /** The browser's part digests do not divide the size as the Media upload does. */
  | "part-digests"
  /** The Profile's Provider offers no direct upload (no public endpoint). */
  | "no-public-endpoint";

export class PhisCdnPublishRefusal extends Error {
  readonly code: PhisCdnPublishRefusalCode;
  readonly detail: Record<string, unknown>;

  constructor(code: PhisCdnPublishRefusalCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "PhisCdnPublishRefusal";
    this.code = code;
    this.detail = detail;
  }
}

/** How long an upload lives without a heartbeat or a part; each one pushes it this far ahead. */
export const PHIS_CDN_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
/** How often the CDN page says it is still sending. */
export const PHIS_CDN_UPLOAD_HEARTBEAT_INTERVAL_MS = 20_000;
/** How long an import that cannot be resumed, or a put, may go without a heartbeat before the prune job ends it. */
export const PHIS_CDN_IMPORT_TTL_MS = 15 * 60 * 1000;
/** How long a resumable import keeps its parts and its reservation: its caller may be a daily job. */
export const PHIS_CDN_IMPORT_RESUME_TTL_MS = 36 * 60 * 60 * 1000;
/** How long an import may go without a heartbeat before another call takes it over. */
export const PHIS_CDN_IMPORT_LAPSE_MS = 60 * 1000;
/** How long a `hashing` upload may go without a heartbeat before the prune job takes it over. */
export const PHIS_CDN_HASHING_LAPSE_MS = 10 * 60 * 1000;
/** How long an ended upload's row is kept. */
export const PHIS_CDN_UPLOAD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** How many parts an import sends at once: its memory is this many parts, plus the one being read. */
export const PHIS_CDN_IMPORT_PART_CONCURRENCY = 2;

const PRESIGN_TTL_MS = 15 * 60 * 1000;
const PART_ATTEMPTS = 3;
/** No byte in either direction on a part or body PUT, the S3 add-on's `idleMs`: not a limit on how long it takes. */
const PUT_IDLE_TIMEOUT_MS = 60_000;
/** Connections that did not come about or broke: the next attempt may find them working. */
const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN",
  "EAI_AGAIN", "ENOTFOUND",
]);
/** How many part addresses an import signs afresh at once, where the storage no longer takes one. */
const PHIS_CDN_IMPORT_SIGN_BATCH = 16;
const CLI_PART_CONCURRENCY = 4;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

/** Whether the CDN's storage checks a signed SHA-256 of what it is sent (the Profile's probe). */
export function phisCdnVerifiesSha256(profile: Pick<SiteCdnProfileRecord, "checksumAlgorithm">) {
  return profile.checksumAlgorithm === "sha256";
}

/* ---------------------------------------------------------------------------------------------- */
/* Checks every road shares                                                                       */
/* ---------------------------------------------------------------------------------------------- */

export function readPhisCdnKeyOrRefuse(name: string, version: string, fileName: string): PhisCdnKeyParts {
  const refusal = explainPhisCdnKeyRefusal(name, version, fileName);
  if (refusal) throw new PhisCdnPublishRefusal("invalid-key", refusal);
  return { key: `${name}/${version}/${fileName}`, name, version, fileName };
}

export function resolvePhisCdnContentTypeOrRefuse(fileName: string, stated?: string | null) {
  try {
    return resolvePhisCdnContentType(fileName, stated);
  } catch (error) {
    throw new PhisCdnPublishRefusal("content-type-refused", error instanceof Error ? error.message : String(error));
  }
}

function refuseTooLarge(sizeBytes: number, maxObjectBytes: number | null) {
  if (maxObjectBytes !== null && sizeBytes > maxObjectBytes) {
    throw new PhisCdnPublishRefusal(
      "too-large",
      `${sizeBytes} bytes is larger than the ${maxObjectBytes} bytes one object may be on this Site (Media settings).`,
      { sizeBytes, maxObjectBytes },
    );
  }
}

function refuseDisabled(bucket: PhisCdnBucket) {
  if ((bucket.profile.flags & PhiMediaStorageProfileFlags.Disabled) !== 0) {
    throw new PhisCdnPublishRefusal("storage-failed", `Storage Profile "${bucket.profile.key}" is disabled and takes no new files.`);
  }
}

/** What a request says about access: `PhisCdnFileFlag` bits and the products a Private file requires. */
export type PhisCdnAccessRequest = { flags?: number; requires?: readonly string[] };

/**
 * The shape of a request's access, or a `TypeError` for what is the caller's fault: a bit
 * `PHIS_CDN_FILE_FLAG_MASK` does not name, `requires` that is not a list of product ids. Whether the
 * combination holds is `resolvePhisCdnAccess`'s, answered as `requires-invalid`.
 */
export function readPhisCdnAccessShape(request: PhisCdnAccessRequest, where = "cdn-publish") {
  const flags = request.flags ?? 0;
  if (!Number.isInteger(flags) || flags < 0 || (flags & ~PHIS_CDN_FILE_FLAG_MASK) !== 0) {
    throw new TypeError(`${where}: \`flags\` holds bits PhisCdnFileFlag does not name.`);
  }
  if (request.requires !== undefined
    && (!Array.isArray(request.requires) || request.requires.some((product) => typeof product !== "string"))) {
    throw new TypeError(`${where}: \`requires\` must be a list of product ids.`);
  }
  return { gated: (flags & PhisCdnFileFlag.Private) !== 0, requires: request.requires as readonly string[] | undefined };
}

/** A file's access, resolved: the state bit, the `phis.products` ids it requires, and the bucket its bytes go to. */
export type PhisCdnResolvedAccess = { stateFlags: number; productIds: number[]; requires: string[]; bucket: PhisCdnBucket };

/**
 * Resolves a request's access against the Site: `requires` with `Private` only, 1 to
 * `PHIS_CDN_REQUIRES_MAX` distinct products of this Site (`requires-invalid` otherwise), and a private bucket
 * with a signing secret (`private-not-configured` otherwise).
 */
export async function resolvePhisCdnAccess(
  db: Pool | PoolClient,
  target: PhisCdnTarget,
  access: { gated: boolean; requires: readonly string[] | undefined },
): Promise<PhisCdnResolvedAccess> {
  if (!access.gated) {
    if (access.requires !== undefined) {
      throw new PhisCdnPublishRefusal("requires-invalid", "`requires` belongs to a Private file; a public file requires nothing.");
    }
    return { stateFlags: 0, productIds: [], requires: [], bucket: target };
  }
  const bucket = phisCdnBucketOf(target, PhisCdnFileFlags.Private);
  const requires = access.requires ?? [];
  if (requires.length === 0 || requires.length > PHIS_CDN_REQUIRES_MAX) {
    throw new PhisCdnPublishRefusal("requires-invalid", `A Private file requires 1 to ${PHIS_CDN_REQUIRES_MAX} products.`);
  }
  if (new Set(requires).size !== requires.length) {
    throw new PhisCdnPublishRefusal("requires-invalid", "`requires` names a product twice.");
  }
  const malformed = requires.find((product) => !isPhisProductId(product));
  if (malformed !== undefined) throw new PhisCdnPublishRefusal("requires-invalid", `"${malformed}" is not a product id (<supplier>:<key>).`);
  const productIds = await readSiteCdnRequiredProducts(db, target.siteId, requires);
  if (!productIds) {
    throw new PhisCdnPublishRefusal("requires-invalid", `\`requires\` names a product ${target.siteKey} does not have: ${requires.join(", ")}.`);
  }
  return { stateFlags: PhisCdnFileFlags.Private, productIds, requires: [...requires], bucket };
}

async function refuseObjectPresent(bucket: PhisCdnBucket, key: string) {
  if (await bucket.storage.headObject(key)) {
    throw new PhisCdnPublishRefusal(
      "object-present",
      `An object already lies at ${key} in the bucket. Catalogue it through the CDN check (adopt), or choose another version.`,
    );
  }
}

/** The Site Space the CDN's copies are counted in; the Server makes it before it publishes. */
async function requireSiteSpaceId(db: Pool | PoolClient, siteId: number) {
  const spaceId = await readSiteMediaSpaceIdWithDb(db, siteId);
  if (spaceId === null) throw new Error("The Site has no Site Space to count its CDN files in.");
  return spaceId;
}

async function reserveSiteBytes(client: PoolClient, siteId: number, bytes: number) {
  const spaceId = await requireSiteSpaceId(client, siteId);
  const reservation = await reserveMediaSpaceQuotaWithDb(client, { spaceId, bytes });
  if (reservation === "reserved") return;
  throw new PhisCdnPublishRefusal(
    "quota-exceeded",
    reservation === "site-full"
      ? "Storing it would pass the operator's limit on the Site's whole media library, which copied CDN files count in."
      : "Storing it would pass the quota of the Site Space, which copied CDN files count in.",
    { requestedBytes: bytes },
  );
}

async function releaseSiteBytes(db: Pool | PoolClient, siteId: number, bytes: number) {
  const spaceId = await readSiteMediaSpaceIdWithDb(db, siteId);
  if (spaceId !== null) await releaseMediaSpaceReservationWithDb(db, { spaceId, bytes });
}

/**
 * Opens the upload row of a key and takes its reservation in one transaction, so a process that dies or a
 * refused reservation leaves neither without the other. Null where an upload of the key is open already.
 */
async function openReservedSiteCdnUpload(
  pool: Pool,
  input: Parameters<typeof insertSiteCdnUpload>[1],
  reserve: (client: PoolClient) => Promise<void> = (client) => reserveSiteBytes(client, input.siteId, input.sizeBytes),
) {
  return await withPoolTransaction(pool, async (client) => {
    const upload = await insertSiteCdnUpload(client, input);
    if (upload) await reserve(client);
    return upload;
  });
}

/**
 * How a recorded copy is booked into the Site Space: `reserved` moves a reservation taken earlier to
 * used, `stored` adds to used without a quota check (the operator's publish, an adopted object), and
 * `none` books nothing (a link).
 */
type PhisCdnBooking = "reserved" | "stored" | "none";

/**
 * Writes the catalogue row and its origin, books the bytes and ends the upload row, in one transaction.
 * Throws `key-taken` where somebody recorded the key in the meantime.
 */
async function recordPhisCdnFile(pool: Pool, target: Pick<PhisCdnTarget, "siteId" | "cdn">, input: {
  parts: PhisCdnKeyParts;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  flags: number;
  origin: SiteCdnFileOriginInput;
  booking: PhisCdnBooking;
  uploadToken?: string | null;
  /** The products a Private file requires (`resolvePhisCdnAccess`); none for a public one. */
  requiredProductIds?: readonly number[];
}): Promise<PhisCdnFileRow> {
  return await withPoolTransaction(pool, async (client) => {
    const recorded = await insertSiteCdnFile(client, {
      requiredProductIds: input.requiredProductIds ?? [],
      siteId: target.siteId,
      key: input.parts.key,
      name: input.parts.name,
      version: input.parts.version,
      fileName: input.parts.fileName,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      contentType: input.contentType,
      flags: input.flags,
      origin: input.origin,
    });
    if (!recorded) throw new PhisCdnPublishRefusal("key-taken", `${input.parts.key} was recorded by somebody else at the same time.`);
    // Ended before the booking, in the order `abortPhisCdnUpload` locks them. An upload somebody ended
    // meanwhile has had its reservation given back: nothing is recorded for it.
    if (input.uploadToken && !await endSiteCdnUpload(client, input.uploadToken, PhisCdnUploadStatusCode.Published)) {
      throw new PhisCdnPublishRefusal("busy", `The upload of ${input.parts.key} was ended before it could be recorded.`);
    }
    if (input.booking === "reserved") {
      await commitMediaSpaceReservationWithDb(client, { spaceId: await requireSiteSpaceId(client, target.siteId), bytes: input.sizeBytes });
    } else if (input.booking === "stored") {
      // The operator's bytes are stored whether or not they fit; without a Site Space there is nothing to count in.
      const spaceId = await readSiteMediaSpaceIdWithDb(client, target.siteId);
      if (spaceId !== null) await changeMediaSpaceUsedBytesWithDb(client, { spaceId, delta: input.sizeBytes });
    }
    return (await readSiteCdnFile(client, target.siteId, input.parts.key, { includeWithdrawn: true }))!;
  });
}

/* ---------------------------------------------------------------------------------------------- */
/* Moving bytes                                                                                   */
/* ---------------------------------------------------------------------------------------------- */

export class PhisCdnStorageRefusal extends Error {
  readonly status: number;
  readonly storageCode: string | null;
  readonly storageMessage: string | null;

  constructor(status: number, storageCode: string | null, storageMessage: string | null = null) {
    super(`The storage refused the upload (${status}${storageCode ? ` ${storageCode}` : ""}).`);
    this.name = "PhisCdnStorageRefusal";
    this.status = status;
    this.storageCode = storageCode;
    this.storageMessage = storageMessage;
  }

  /**
   * A presigned address the storage no longer takes: 403 (AWS `AccessDenied`, `Request has expired`), or,
   * as Garage answers a lapsed one, 400 `InvalidRequest` saying `Date is too old`.
   */
  get addressRefused() {
    return this.status === 403
      || (this.status === 400 && /too old|expired/iu.test(`${this.storageCode ?? ""} ${this.storageMessage ?? ""}`));
  }

  /** Whether the same upload may be taken later: the storage is busy or failing, or the address or assembly lapsed. */
  get temporary() {
    return this.status === 408 || this.status === 429 || this.status >= 500
      || this.storageCode === "RequestTimeout" || this.storageCode === "NoSuchUpload"
      || /too old|expired/iu.test(`${this.storageCode ?? ""} ${this.storageMessage ?? ""}`);
  }

  /** A part whose bytes did not match the digest signed into its request. */
  get digestMismatch() {
    return this.status === 400 && /digest|checksum|sha256/iu.test(this.storageCode ?? "");
  }
}

export class PhisCdnBodyLengthError extends Error {
  constructor(expected: number, received: number) {
    super(`The body carried ${received} bytes where ${expected} were expected.`);
    this.name = "PhisCdnBodyLengthError";
  }
}

/** Stops a body that carries more or fewer bytes than its stated length, so a PUT is never left waiting. */
function exactLength(expected: number) {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > expected) callback(new PhisCdnBodyLengthError(expected, received));
      else callback(null, chunk);
    },
    flush(callback) {
      callback(received === expected ? null : new PhisCdnBodyLengthError(expected, received));
    },
  });
}

/**
 * One body to one presigned address, its length stated, streamed and never buffered here; answers the
 * entity tag. A body of another length fails as `PhisCdnBodyLengthError`, a refusal of the storage as
 * `PhisCdnStorageRefusal`.
 */
export function putPhisCdnBody(input: {
  url: string;
  headers?: Record<string, string>;
  body: Readable | Buffer;
  length: number;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
}) {
  const target = new URL(input.url);
  const client = target.protocol === "https:" ? https : http;
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      request.destroy();
      reject(error);
    };
    const request = client.request(target, {
      method: "PUT",
      headers: { ...(input.headers ?? {}), "content-length": String(input.length) },
      ...(input.signal ? { signal: input.signal } : {}),
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        if (settled) return;
        settled = true;
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          resolve(String(response.headers.etag ?? ""));
          return;
        }
        const body = Buffer.concat(chunks).toString("utf8");
        reject(new PhisCdnStorageRefusal(
          status, /<Code>([^<]+)<\/Code>/u.exec(body)?.[1] ?? null, /<Message>([^<]+)<\/Message>/u.exec(body)?.[1] ?? null,
        ));
      });
      response.on("error", fail);
    });
    request.on("error", fail);
    // Named as the S3 add-on names its own limits, so it reads as a storage that does not answer.
    const idleMs = input.idleTimeoutMs ?? PUT_IDLE_TIMEOUT_MS;
    request.setTimeout(idleMs, () => {
      fail(Object.assign(new Error(`The storage sent nothing for ${idleMs} ms.`), { name: "TimeoutError" }));
    });
    if (Buffer.isBuffer(input.body)) {
      if (input.body.length !== input.length) {
        fail(new PhisCdnBodyLengthError(input.length, input.body.length));
        return;
      }
      request.end(input.body);
      return;
    }
    const counted = input.body.pipe(exactLength(input.length));
    input.body.on("error", fail);
    counted.on("error", fail);
    counted.pipe(request);
  });
}

async function withRetry<T>(
  work: () => Promise<T>,
  attempts = PART_ATTEMPTS,
  isFinal: (error: unknown) => boolean = () => false,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      // A body of the wrong length, bytes refused by digest and an address no longer taken will be so again.
      if (error instanceof PhisCdnBodyLengthError
        || (error instanceof PhisCdnStorageRefusal && (error.digestMismatch || error.addressRefused))
        || isFinal(error)) break;
    }
  }
  throw lastError;
}

/** The parts of an assembly in order, as `completeUpload` wants them. */
function sortParts(parts: readonly { partNumber: number; eTag: string }[]) {
  return [...parts].map((part) => ({ partNumber: part.partNumber, eTag: part.eTag }))
    .sort((left, right) => left.partNumber - right.partNumber);
}

/** Gives an assembly up: an empty completion is how a Provider is told to abort (`media-upload-staging.ts`). */
async function abandonAssembly(storage: PhisCdnStorage, key: string, uploadId: string | null) {
  if (!uploadId) return;
  await storage.completeUpload({ storageKey: key, completion: { uploadId, parts: [] } }).catch(() => null);
}

/**
 * The whole object's SHA-256 from the bucket, and each part's where it was sent in parts.
 *
 * Read range by range, one part (or 16 MiB) at a time, so each request stays bounded and every part's
 * digest falls out of the same pass. A whole GET would work too since @phis/storage-s3 validates
 * response checksums only when asked (6d7dd15; before it, an assembled object's composite checksum was
 * compared with the body's plain SHA-256 and refused, measured against Garage 2.3.0).
 */
export async function hashPhisCdnObject(
  storage: Pick<PhisCdnStorage, "getObjectRangeStream" | "headObject">,
  key: string,
  options: { sizeBytes?: number; partSizeBytes?: number | null; onProgress?: () => Promise<void> | void; progressEveryMs?: number } = {},
) {
  const size = options.sizeBytes ?? (await storage.headObject(key))?.byteSize;
  if (size === undefined) return null;
  const whole = createHash("sha256");
  const parts: string[] = [];
  const step = options.partSizeBytes ?? resolvePhiMediaUploadPartSizeBytes(Math.max(1, size));
  let bytes = 0;
  let lastBeat = Date.now();
  while (bytes < size) {
    const partStart = bytes;
    const part = createHash("sha256");
    while (bytes < Math.min(size, partStart + step)) {
      const served = await storage.getObjectRangeStream(key, { offset: bytes, length: Math.min(size, partStart + step) - bytes });
      if (!served) return null;
      let read = 0;
      for await (const raw of served.body as unknown as AsyncIterable<Uint8Array>) {
        const chunk = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        whole.update(chunk);
        part.update(chunk);
        read += chunk.length;
      }
      if (read === 0) return null;
      bytes += read;
      if (options.onProgress && Date.now() - lastBeat >= (options.progressEveryMs ?? PHIS_CDN_UPLOAD_HEARTBEAT_INTERVAL_MS)) {
        lastBeat = Date.now();
        await options.onProgress();
      }
    }
    if (options.partSizeBytes) parts.push(part.digest("hex"));
  }
  return { sha256: whole.digest("hex"), parts, bytes };
}

/* ---------------------------------------------------------------------------------------------- */
/* The operator's publish from a file on disk                                                     */
/* ---------------------------------------------------------------------------------------------- */

/*
 * What lets an interrupted multipart upload carry on: the storage's name for the assembly, kept beside
 * the stage because nothing else outlives the command. The parts themselves are the storage's to report
 * (`resumeUploadPlan`), so this holds no tally that could disagree with it.
 */
type ResumeState = { key: string; sizeBytes: number; sha256: string; contentType: string; uploadId: string };

function resumeStatePath(root: string, siteKey: string, key: string) {
  return path.join(root, "cdn-uploads", `${siteKey}-${createHash("sha256").update(key).digest("hex").slice(0, 24)}.json`);
}

function readResumeState(file: string): ResumeState | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as ResumeState;
  } catch {
    return null;
  }
}

function writeResumeState(file: string, state: ResumeState) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

/** The whole file's SHA-256 and, where it goes in parts, each part's, in one read. */
async function hashFile(file: string, partSizeBytes: number | null) {
  const whole = createHash("sha256");
  const parts: string[] = [];
  let part = partSizeBytes ? createHash("sha256") : null;
  let inPart = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024 }) as AsyncIterable<Buffer>) {
    whole.update(chunk);
    if (!part || !partSizeBytes) continue;
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(partSizeBytes - inPart, chunk.length - offset);
      part.update(chunk.subarray(offset, offset + take));
      inPart += take;
      offset += take;
      if (inPart === partSizeBytes) {
        parts.push(part.digest("hex"));
        part = createHash("sha256");
        inPart = 0;
      }
    }
  }
  if (part && inPart > 0) parts.push(part.digest("hex"));
  return { sha256: whole.digest("hex"), parts };
}

function noDirectUpload(target: PhisCdnBucket): never {
  throw new PhisCdnPublishRefusal(
    "no-public-endpoint",
    `Storage Profile "${target.profile.key}" has no public endpoint, so its Provider offers no direct upload. ` +
    "Set publicEndpoint to the address this host reaches the storage at (it may equal endpoint).",
  );
}

/**
 * `phis cdn publish`: one file from disk, straight to the storage over the Provider's upload plan, then
 * recorded with origin `cli`. The operator's: no Media limit applies, and the bytes count in the Site
 * Space whether or not they fit. `private` puts the bytes into the private bucket and records the file as
 * Private with what it requires.
 */
export async function publishPhisCdnFileFromDisk(pool: Pool, target: PhisCdnTarget, input: {
  root: string;
  file: string;
  name: string;
  version: string;
  fileName: string;
  contentType?: string;
  os: number;
  arch: number;
  private?: { requires: readonly string[] } | null;
  progress: (line: string) => void;
}) {
  const access = await resolvePhisCdnAccess(pool, target, input.private
    ? { gated: true, requires: input.private.requires }
    : { gated: false, requires: undefined });
  const bucket = access.bucket;
  refuseDisabled(bucket);
  const stat = statSync(input.file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`${input.file} is not a file.`);
  const parts = readPhisCdnKeyOrRefuse(input.name, input.version, input.fileName);
  const contentType = resolvePhisCdnContentTypeOrRefuse(parts.fileName, input.contentType);
  const flags = encodePhisCdnPlatformFlags(input.os, input.arch) | access.stateFlags;

  if (await readSiteCdnFile(pool, target.siteId, parts.key, { includeWithdrawn: true })) {
    throw new PhisCdnPublishRefusal("key-taken", `${parts.key} is already published on ${target.siteKey}. A key is written once: publish a new version.`);
  }
  const sizeBytes = stat.size;
  // The row an interrupted run of this command left open is its own to carry on: it names no person.
  const isOwn = (open: SiteCdnUploadRecord) =>
    open.origin === PhisCdnFileOrigin.Upload && open.actorUserId === null && open.sizeBytes === sizeBytes;
  const early = await readOpenSiteCdnUpload(pool, target.siteId, parts.key);
  if (early && !isOwn(early)) throw new PhisCdnPublishRefusal("busy", `An upload of ${parts.key} is open elsewhere.`);
  await refuseObjectPresent(bucket, parts.key);

  const { storage } = bucket;
  const partSizeBytes = resolvePhiMediaUploadPartSizeBytes(sizeBytes);
  const multipart = sizeBytes > partSizeBytes;
  input.progress(`Reading ${path.basename(input.file)} (${sizeBytes} bytes)...`);
  const digest = await hashFile(input.file, multipart ? partSizeBytes : null);
  if (multipart && digest.parts.length !== resolvePhiMediaUploadPartCount(sizeBytes)) {
    throw new Error("The file changed while it was read.");
  }
  const partSha256 = multipart ? digest.parts : [digest.sha256];
  const spaceId = await readSiteMediaSpaceIdWithDb(pool, target.siteId);
  let upload = await readOpenSiteCdnUpload(pool, target.siteId, parts.key);
  if (upload) {
    if (!isOwn(upload) || !samePartDigests(upload.partSha256, partSha256)
      || !await renewSiteCdnUpload(pool, upload.token, PHIS_CDN_UPLOAD_TTL_MS)) {
      throw new PhisCdnPublishRefusal("busy", `An upload of ${parts.key} is open elsewhere.`);
    }
  } else {
    upload = await openReservedSiteCdnUpload(pool, {
      token: randomUUID().replace(/-/gu, "") + randomUUID().replace(/-/gu, ""),
      siteId: target.siteId,
      key: parts.key,
      name: parts.name,
      version: parts.version,
      fileName: parts.fileName,
      sizeBytes,
      contentType,
      partSizeBytes,
      partSha256,
      expectedSha256: null,
      fileFlags: flags,
      // The table knows uploads of parts and Add-ons' fetches; this is the former, by nobody signed in.
      origin: PhisCdnFileOrigin.Upload,
      actorUserId: null,
      addonId: null,
      sourceUrl: null,
      providerUploadId: null,
      ttlMs: PHIS_CDN_UPLOAD_TTL_MS,
    }, async (client) => {
      if (spaceId !== null) await holdMediaSpaceBytesWithDb(client, { spaceId, bytes: sizeBytes });
    });
    if (!upload) throw new PhisCdnPublishRefusal("busy", `An upload of ${parts.key} is open elsewhere.`);
  }
  const token = upload.token;
  try {
  // Asked again with the row held: the key may have been recorded while the file was read.
  if (await readSiteCdnFile(pool, target.siteId, parts.key, { includeWithdrawn: true })) {
    throw new PhisCdnPublishRefusal("key-taken", `${parts.key} is already published on ${target.siteKey}. A key is written once: publish a new version.`);
  }
  await refuseObjectPresent(bucket, parts.key);
  // Digests go into the signature only where the probe found the storage verifies SHA-256.
  const verifies = phisCdnVerifiesSha256(bucket.profile);
  const expiresAt = new Date(Date.now() + PRESIGN_TTL_MS).toISOString();
  const stateFile = resumeStatePath(input.root, target.siteKey, parts.key);

  let plan: PhiMediaUploadPlan | null = null;
  let uploaded: { partNumber: number; eTag: string }[] = [];
  const previous = readResumeState(stateFile);
  if (multipart && previous && previous.key === parts.key && previous.sizeBytes === sizeBytes && previous.sha256 === digest.sha256) {
    const resumption = await storage.resumeUploadPlan({
      storageKey: parts.key,
      uploadId: previous.uploadId,
      contentType: previous.contentType,
      sizeBytes,
      expiresAt,
      ...(verifies ? { partChecksums: digest.parts } : {}),
    });
    if (resumption) {
      plan = resumption.plan;
      uploaded = resumption.uploaded.map((part) => ({ partNumber: part.partNumber, eTag: part.eTag }));
      input.progress(`Carrying on an earlier upload: ${uploaded.length} of ${digest.parts.length} parts are there.`);
    }
  }
  if (!plan) {
    plan = await storage.createUploadPlan({
      token: randomUUID(),
      storageKey: parts.key,
      contentType,
      sizeBytes,
      expiresAt,
      proxyUploadUrl: "",
      mayAssembleFromParts: multipart,
      ...(verifies && !multipart ? { checksum: { algorithm: "sha256" as const, value: digest.sha256 } } : {}),
      ...(verifies && multipart ? { partChecksums: digest.parts } : {}),
    });
  }

  let completion: unknown;
  if (plan.kind === "proxy-stream") {
    noDirectUpload(bucket);
  } else if (plan.kind === "presigned-put") {
    input.progress("Uploading...");
    const single = plan;
    await withRetry(() => putPhisCdnBody({
      url: single.url, headers: single.headers, body: createReadStream(input.file), length: sizeBytes,
    }));
  } else {
    writeResumeState(stateFile, { key: parts.key, sizeBytes, sha256: digest.sha256, contentType, uploadId: plan.uploadId });
    const queue = [...plan.parts];
    const total = digest.parts.length;
    const sent: { partNumber: number; eTag: string }[] = [];
    const partSize = plan.partSizeBytes;
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const start = (next.partNumber - 1) * partSize;
        const length = Math.min(partSize, sizeBytes - start);
        const current = next;
        const eTag = await withRetry(() => putPhisCdnBody({
          url: current.url,
          headers: current.headers,
          body: length === 0 ? Buffer.alloc(0) : createReadStream(input.file, { start, end: start + length - 1 }),
          length,
        }));
        if (!eTag) throw new Error(`The storage answered part ${next.partNumber} without an entity tag.`);
        sent.push({ partNumber: next.partNumber, eTag });
        await renewSiteCdnUpload(pool, token, PHIS_CDN_UPLOAD_TTL_MS);
        input.progress(`part ${uploaded.length + sent.length}/${total}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CLI_PART_CONCURRENCY, queue.length) }, worker));
    completion = { uploadId: plan.uploadId, parts: sortParts([...uploaded, ...sent]) };
  }

  const head: PhisMediaObjectHead | null = await storage.completeUpload({ storageKey: parts.key, completion });
  if (!head) throw new Error(`The storage holds nothing at ${parts.key} after the upload.`);
  if (head.byteSize !== sizeBytes) {
    throw new Error(`The storage holds ${head.byteSize} bytes at ${parts.key}, not ${sizeBytes}. Nothing was recorded.`);
  }
  if (head.checksum?.algorithm === "sha256" && head.checksum.value.toLowerCase() !== digest.sha256) {
    throw new Error(`The storage reports another SHA-256 for ${parts.key} than the file has. Nothing was recorded.`);
  }
  rmSync(stateFile, { force: true });

  const row = await recordPhisCdnFile(pool, target, {
    parts,
    sizeBytes,
    sha256: digest.sha256,
    contentType,
    flags,
    origin: { origin: PhisCdnFileOrigin.Cli, addonId: null, actorUserId: null, sourceUrl: null },
    booking: spaceId === null ? "stored" : "reserved",
    uploadToken: token,
    requiredProductIds: access.productIds,
  });
  return { file: presentPhisCdnFile(row, target.cdn.publicBaseUrl), verified: verifies };
  } catch (error) {
    // The row and its reservation go; the assembly and its resume state stay for the next run.
    await withPoolTransaction(pool, async (client) => {
      if (await endSiteCdnUpload(client, token, PhisCdnUploadStatusCode.Aborted, { code: "publish_failed", message: String(error) })) {
        await releaseSiteBytes(client, target.siteId, sizeBytes);
      }
    }).catch(() => {});
    throw error;
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* A Maintainer's upload from the CDN page                                                        */
/* ---------------------------------------------------------------------------------------------- */

/** The length of part `partNumber` of a body of `sizeBytes` cut at `partSizeBytes`. */
export function phisCdnPartLength(sizeBytes: number, partSizeBytes: number, partNumber: number) {
  const start = (partNumber - 1) * partSizeBytes;
  return Math.max(0, Math.min(partSizeBytes, sizeBytes - start));
}

/**
 * The part numbers the storage holds for an upload: the assembly's, or the single object once it landed.
 * `sign` names the parts the caller is about to send, whose addresses `resumption.plan.parts` then answers
 * where the storage does not hold them yet; none by default, since asking what is held needs no address.
 */
export async function listPhisCdnUploadedParts(target: PhisCdnTarget, upload: SiteCdnUploadRecord, sign: readonly number[] = []) {
  if (upload.providerUploadId) {
    const resumption = await target.storage.resumeUploadPlan({
      storageKey: upload.key,
      uploadId: upload.providerUploadId,
      contentType: upload.contentType,
      sizeBytes: upload.sizeBytes,
      expiresAt: new Date(Date.now() + PRESIGN_TTL_MS).toISOString(),
      partNumbers: sign,
      ...(phisCdnVerifiesSha256(target.profile) && upload.partSha256 ? { partChecksums: upload.partSha256 } : {}),
    });
    if (!resumption) return { uploaded: [] as number[], resumption: null };
    return { uploaded: resumption.uploaded.map((part) => part.partNumber).sort((a, b) => a - b), resumption };
  }
  return { uploaded: (await target.storage.headObject(upload.key)) ? [1] : [], resumption: null };
}

function readPartDigests(sizeBytes: number, value: unknown) {
  const count = resolvePhiMediaUploadPartCount(sizeBytes);
  if (!Array.isArray(value) || value.length !== count || value.some((entry) => typeof entry !== "string" || !SHA256_PATTERN.test(entry))) {
    throw new PhisCdnPublishRefusal(
      "part-digests",
      `A body of ${sizeBytes} bytes is described by ${count} part digest(s), each 64 lowercase hex digits.`,
      { partCount: count },
    );
  }
  return value as string[];
}

function samePartDigests(left: readonly string[] | null, right: readonly string[]) {
  return left !== null && left.length === right.length && left.every((digest, index) => digest === right[index]);
}

/**
 * Opens a Maintainer's upload, or carries on the open one of the same key, size and part digests by the
 * same person. Answers the upload and the parts the storage holds already.
 */
export async function openPhisCdnBrowserUpload(pool: Pool, target: PhisCdnTarget, init: PhisCdnUploadInitV1, input: {
  actorUserId: number;
  maxObjectBytes: number | null;
}): Promise<{ upload: SiteCdnUploadRecord; uploaded: number[]; resumed: boolean }> {
  if (!Number.isSafeInteger(init.sizeBytes) || init.sizeBytes <= 0) {
    throw new PhisCdnPublishRefusal("invalid-key", "sizeBytes must be a positive integer.");
  }
  const parts = readPhisCdnKeyOrRefuse(init.name, init.version, init.fileName);
  const contentType = resolvePhisCdnContentTypeOrRefuse(parts.fileName, init.contentType);
  const os = init.os ?? 0;
  const arch = init.arch ?? 0;
  if (!isPhisCdnPlatform(os, arch)) {
    throw new PhisCdnPublishRefusal("invalid-key", "os and arch must be PhisCdnFileOs and PhisCdnFileArch bits.");
  }
  // A Private file from the CDN page needs its `requires` kept with the open upload until the prune job may
  // finish it; that is not built, so the page publishes public files and `phis cdn publish --private` the rest.
  if ((init.flags ?? 0) !== 0 || init.requires !== undefined) {
    throw new PhisCdnPublishRefusal(
      "private-not-configured",
      "The CDN page publishes public files; publish a Private file with phis cdn publish --private --requires.",
    );
  }
  refuseTooLarge(init.sizeBytes, input.maxObjectBytes);
  const partSha256 = readPartDigests(init.sizeBytes, init.partSha256);
  refuseDisabled(target);

  const open = await readOpenSiteCdnUpload(pool, target.siteId, parts.key);
  if (open) {
    const mine = open.origin === PhisCdnFileOrigin.Upload && open.actorUserId === input.actorUserId;
    if (mine && open.status !== PhisCdnUploadStatusCode.Hashing && open.sizeBytes === init.sizeBytes
      && samePartDigests(open.partSha256, partSha256)) {
      await renewSiteCdnUpload(pool, open.token, PHIS_CDN_UPLOAD_TTL_MS);
      const { uploaded } = await listPhisCdnUploadedParts(target, open);
      return { upload: open, uploaded, resumed: true };
    }
    throw new PhisCdnPublishRefusal("busy", `An upload of ${parts.key} is open elsewhere.`, mine ? { token: open.token } : {});
  }
  if (await readSiteCdnFile(pool, target.siteId, parts.key, { includeWithdrawn: true })) {
    throw new PhisCdnPublishRefusal("key-taken", `${parts.key} is published already, or was and has been withdrawn. A key is written once.`);
  }
  await refuseObjectPresent(target, parts.key);

  const partSizeBytes = resolvePhiMediaUploadPartSizeBytes(init.sizeBytes);
  const multipart = init.sizeBytes > partSizeBytes;
  const token = randomUUID().replace(/-/gu, "") + randomUUID().replace(/-/gu, "");
  const upload = await openReservedSiteCdnUpload(pool, {
    token,
    siteId: target.siteId,
    key: parts.key,
    name: parts.name,
    version: parts.version,
    fileName: parts.fileName,
    sizeBytes: init.sizeBytes,
    contentType,
    partSizeBytes,
    partSha256,
    expectedSha256: null,
    fileFlags: encodePhisCdnPlatformFlags(os, arch),
    origin: PhisCdnFileOrigin.Upload,
    actorUserId: input.actorUserId,
    addonId: null,
    sourceUrl: null,
    providerUploadId: null,
    ttlMs: PHIS_CDN_UPLOAD_TTL_MS,
  });
  if (!upload) throw new PhisCdnPublishRefusal("busy", `An upload of ${parts.key} is open elsewhere.`);
  try {
    const verifies = phisCdnVerifiesSha256(target.profile);
    const plan = await target.storage.createUploadPlan({
      token,
      storageKey: parts.key,
      contentType,
      sizeBytes: init.sizeBytes,
      expiresAt: new Date(Date.now() + PRESIGN_TTL_MS).toISOString(),
      proxyUploadUrl: "",
      mayAssembleFromParts: multipart,
      ...(verifies && !multipart ? { checksum: { algorithm: "sha256" as const, value: partSha256[0]! } } : {}),
      ...(verifies && multipart ? { partChecksums: partSha256 } : {}),
    });
    if (plan.kind === "proxy-stream") noDirectUpload(target);
    if (multipart && plan.kind !== "multipart-put") {
      throw new PhisCdnPublishRefusal("storage-failed", `Storage Profile "${target.profile.key}" did not offer an upload in parts.`);
    }
    if (plan.kind === "multipart-put") {
      await setSiteCdnUploadProviderId(pool, token, plan.uploadId);
      upload.providerUploadId = plan.uploadId;
    }
  } catch (error) {
    await abortPhisCdnUpload(pool, target, upload, PhisCdnUploadStatusCode.Aborted, null);
    throw error;
  }
  return { upload, uploaded: [], resumed: false };
}

/**
 * Relays one part of a Maintainer's upload from the request to the storage, streamed. The part's length
 * is the Media upload's division of the size; a body of another length is refused before or as it
 * streams, and a part the storage holds already is answered as there.
 */
export async function relayPhisCdnUploadPart(pool: Pool, target: PhisCdnTarget, upload: SiteCdnUploadRecord, input: {
  partNumber: number;
  body: Readable;
  declaredLength: number | null;
  signal?: AbortSignal;
}): Promise<{ uploaded: number }> {
  const count = resolvePhiMediaUploadPartCount(upload.sizeBytes);
  const length = phisCdnPartLength(upload.sizeBytes, upload.partSizeBytes, input.partNumber);
  if (input.partNumber < 1 || input.partNumber > count || length === 0) {
    throw new PhisCdnPublishRefusal("part-digests", `Part ${input.partNumber} is not one of the ${count} part(s) of this upload.`);
  }
  if (input.declaredLength !== null && input.declaredLength !== length) {
    throw new PhisCdnBodyLengthError(length, input.declaredLength);
  }
  if (!await renewSiteCdnUpload(pool, upload.token, PHIS_CDN_UPLOAD_TTL_MS)) {
    throw new PhisCdnPublishRefusal("busy", "This upload is not open for parts any more.");
  }
  const verifies = phisCdnVerifiesSha256(target.profile);
  if (upload.providerUploadId) {
    const { resumption, uploaded } = await listPhisCdnUploadedParts(target, upload, [input.partNumber]);
    if (!resumption) throw new PhisCdnPublishRefusal("storage-failed", "The storage no longer knows this upload.");
    const part = resumption.plan.parts.find((entry) => entry.partNumber === input.partNumber);
    if (!part) {
      input.body.resume();
      return { uploaded: uploaded.length };
    }
    await putPhisCdnBody({ url: part.url, headers: part.headers, body: input.body, length, signal: input.signal });
    return { uploaded: uploaded.length + 1 };
  }
  const plan = await target.storage.createUploadPlan({
    token: upload.token,
    storageKey: upload.key,
    contentType: upload.contentType,
    sizeBytes: upload.sizeBytes,
    expiresAt: new Date(Date.now() + PRESIGN_TTL_MS).toISOString(),
    proxyUploadUrl: "",
    ...(verifies && upload.partSha256 ? { checksum: { algorithm: "sha256" as const, value: upload.partSha256[0]! } } : {}),
  });
  if (plan.kind !== "presigned-put") noDirectUpload(target);
  await putPhisCdnBody({ url: plan.url, headers: plan.headers, body: input.body, length, signal: input.signal });
  return { uploaded: 1 };
}

/**
 * Moves an upload whose parts are all in to `hashing`. Throws `parts_missing` (as `part-digests` with the
 * parts in `detail`) where some are not.
 */
export async function completePhisCdnBrowserUpload(pool: Pool, target: PhisCdnTarget, upload: SiteCdnUploadRecord) {
  const count = resolvePhiMediaUploadPartCount(upload.sizeBytes);
  const { uploaded } = await listPhisCdnUploadedParts(target, upload);
  if (uploaded.length !== count) {
    return { ok: false as const, uploaded };
  }
  if (!await startSiteCdnUploadHashing(pool, upload.token)) {
    throw new PhisCdnPublishRefusal("busy", "This upload is not open any more.");
  }
  return { ok: true as const, uploaded };
}

/**
 * Finishes a `hashing` upload: completes the assembly where it is still open, compares the size, hashes
 * the object from the bucket -- each part against the digest the page sent -- and records it with origin
 * `upload`. Safe to run again on an upload whose instance died half way (the prune job does).
 * A mismatch removes the object and ends the upload `failed`.
 */
export async function finishPhisCdnUpload(pool: Pool, target: PhisCdnTarget, upload: SiteCdnUploadRecord) {
  const fail = async (code: string, message: string, removeObject: boolean) => {
    if (removeObject) await target.storage.deleteObject(upload.key).catch(() => false);
    await abortPhisCdnUpload(pool, target, upload, PhisCdnUploadStatusCode.Failed, { code, message });
    return { ok: false as const, code, message };
  };
  try {
    let head = await target.storage.headObject(upload.key);
    if (!head) {
      if (upload.providerUploadId) {
        const { resumption } = await listPhisCdnUploadedParts(target, upload);
        if (!resumption) return await fail("storage_failed", "The storage holds neither the object nor the upload.", false);
        head = await target.storage.completeUpload({
          storageKey: upload.key,
          completion: { uploadId: upload.providerUploadId, parts: sortParts(resumption.uploaded) },
        });
      } else {
        head = await target.storage.completeUpload({ storageKey: upload.key });
      }
    }
    if (!head) return await fail("storage_failed", `The storage holds nothing at ${upload.key} after the upload.`, false);
    if (head.byteSize !== upload.sizeBytes) {
      return await fail("size_mismatch", `The storage holds ${head.byteSize} bytes at ${upload.key}, not ${upload.sizeBytes}.`, true);
    }
    const digest = await hashPhisCdnObject(target.storage, upload.key, {
      sizeBytes: head.byteSize,
      partSizeBytes: upload.partSizeBytes,
      onProgress: () => beatSiteCdnUploadHashing(pool, upload.token),
    });
    if (!digest || digest.bytes !== upload.sizeBytes) {
      return await fail("size_mismatch", `The object at ${upload.key} could not be read whole.`, true);
    }
    if (upload.partSha256 && !samePartDigests(upload.partSha256, digest.parts.length === 0 ? [digest.sha256] : digest.parts)) {
      return await fail("checksum_mismatch", "The bytes in the storage are not the ones the page hashed.", true);
    }
    const row = await recordPhisCdnFile(pool, target, {
      parts: { key: upload.key, name: upload.name, version: upload.version, fileName: upload.fileName },
      sizeBytes: upload.sizeBytes,
      sha256: digest.sha256,
      contentType: upload.contentType,
      flags: upload.fileFlags,
      origin: { origin: PhisCdnFileOrigin.Upload, addonId: null, actorUserId: upload.actorUserId, sourceUrl: null },
      booking: "reserved",
      uploadToken: upload.token,
    });
    return { ok: true as const, row };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const keyTaken = error instanceof PhisCdnPublishRefusal && error.code === "key-taken";
    return await fail(keyTaken ? "key_taken" : "storage_failed", message, false);
  }
}

/**
 * Ends an upload that will not be published -- aborted by its Maintainer, run out, failed -- gives its
 * reservation back and its assembly up. Only the caller that ends the row does either, so two callers
 * never release one reservation twice. An object that landed at the key is removed too: the key was never
 * recorded, so nothing else can own the object.
 */
export async function abortPhisCdnUpload(
  pool: Pool,
  target: PhisCdnTarget | null,
  upload: SiteCdnUploadRecord,
  status: number,
  error: { code: string; message: string } | null,
  /** `from`: the statuses the row may be ended from; every open one where not stated. */
  options: { from?: readonly number[] } = {},
) {
  const ended = await withPoolTransaction(pool, async (client) => {
    const row = await endSiteCdnUpload(client, upload.token, status, error, options);
    if (row) await releaseSiteBytes(client, upload.siteId, upload.sizeBytes);
    return row;
  });
  if (!ended) return false;
  // A Private import or put went to the private bucket; a CDN that lost it since has nothing there to give up.
  const bucket = target && ((upload.fileFlags & PhisCdnFileFlags.Private) === 0 ? target : target.private);
  if (bucket) {
    await abandonAssembly(bucket.storage, upload.key, upload.providerUploadId);
    // What landed at the key -- a single body, or an assembly completed before the upload failed -- is
    // nobody else's: the key was never recorded, and an object of another origin was refused at the start.
    if (!await readSiteCdnFile(pool, upload.siteId, upload.key, { includeWithdrawn: true })) {
      await bucket.storage.deleteObject(upload.key).catch(() => false);
    }
  }
  return true;
}

/* ---------------------------------------------------------------------------------------------- */
/* An Add-on's import and link (`cdn-publish:v1`)                                                 */
/* ---------------------------------------------------------------------------------------------- */

/** A request that is not of the contract's shape is the caller's fault, and throws. */
function readRequestShape(request: PhisCdnImportRequestV1 | PhisCdnLinkRequestV1, sha256Required: boolean) {
  const fault = (message: string): never => {
    throw new TypeError(`cdn-publish: ${message}`);
  };
  if (!request || typeof request !== "object") fault("a request must be an object.");
  for (const field of ["name", "version", "fileName", "url"] as const) {
    if (typeof request[field] !== "string") fault(`\`${field}\` must be a string.`);
  }
  try {
    new URL(request.url);
  } catch {
    fault(`\`url\` "${request.url}" is not an address.`);
  }
  if (!Number.isSafeInteger(request.sizeBytes) || request.sizeBytes <= 0) fault("`sizeBytes` must be a positive integer.");
  if (request.sha256 === null) {
    if (sha256Required) fault("a link needs a `sha256`.");
  } else if (typeof request.sha256 !== "string" || !SHA256_PATTERN.test(request.sha256)) {
    fault("`sha256` must be 64 lowercase hex digits.");
  }
  if (request.contentType !== undefined && typeof request.contentType !== "string") fault("`contentType` must be a string.");
  const os = request.os ?? 0;
  const arch = request.arch ?? 0;
  if (!Number.isInteger(os) || os < 0 || (os & ~PHIS_CDN_FILE_OS_MASK) !== 0) fault("`os` holds bits PhisCdnFileOs does not name.");
  if (!Number.isInteger(arch) || arch < 0 || (arch & ~PHIS_CDN_FILE_ARCH_MASK) !== 0) fault("`arch` holds bits PhisCdnFileArch does not name.");
  return { os, arch, access: readPhisCdnAccessShape(request) };
}

export type PhisCdnAddonCaller = {
  addonId: string;
  /** The stage's `cdn.importHosts`. */
  importHosts: readonly string[];
  /** The Site's `max_object_bytes`. */
  maxObjectBytes: number;
  /** Told of every refusal, for the Server's log. */
  onRefusal?: (refusal: { code: string; message: string; key: string | null }) => void;
  /** Told where a link now sends a visitor: the same bytes, linked again from another address. */
  onLinkMoved?: (move: { key: string; from: string | null; to: string }) => void;
  /** Told where an import stopped and was kept for a later call. */
  onInterrupted?: (interrupted: { key: string; reason: string; message: string; partsHeld: number; partsTotal: number }) => void;
  /** Told where an import carried on an earlier one, with the parts it did not send again. */
  onResumed?: (resumed: { key: string; partsReused: number }) => void;
  /** For tests: the resolver and the transport `fetchPhisOutbound` uses. */
  outbound?: Pick<PhisOutboundOptions, "resolve" | "transport">;
};

/** The checks import and link share, ahead of anything stored or fetched. */
async function checkAddonRequest(
  pool: Pool,
  target: PhisCdnTarget | null,
  request: PhisCdnImportRequestV1 | PhisCdnLinkRequestV1,
  caller: PhisCdnAddonCaller,
) {
  if (!target) throw new PhisCdnPublishRefusal("not-configured", "This Site has no CDN.");
  const parts = readPhisCdnKeyOrRefuse(request.name, request.version, request.fileName);
  const contentType = resolvePhisCdnContentTypeOrRefuse(parts.fileName, request.contentType);
  refuseTooLarge(request.sizeBytes, caller.maxObjectBytes);
  const hostRefusal = explainPhisOutboundUrlRefusal(new URL(request.url), buildPhisCdnImportPolicy(caller.importHosts));
  if (hostRefusal) throw new PhisCdnPublishRefusal("host-not-allowed", hostRefusal);
  if (await isSiteCdnNameHeldByOthers(pool, target.siteId, parts.name, caller.addonId)) {
    throw new PhisCdnPublishRefusal(
      "name-not-yours",
      `The name ${parts.name} holds files of another origin; ${caller.addonId} imports and links only under a name that is new or wholly its own.`,
    );
  }
  return { target, parts, contentType };
}

function asRefusal<T extends string>(error: unknown, allowed: readonly T[], fallback: T): { code: T; message: string } | null {
  if (error instanceof PhisCdnPublishRefusal) {
    const code = error.code === "object-present" ? "key-taken" : error.code;
    return { code: (allowed as readonly string[]).includes(code) ? code as T : fallback, message: error.message };
  }
  return null;
}

const IMPORT_REFUSALS: readonly PhisCdnImportRefusalV1[] = [
  "not-configured", "invalid-key", "name-not-yours", "key-taken", "busy", "host-not-allowed", "content-type-refused",
  "too-large", "quota-exceeded", "size-mismatch", "checksum-mismatch", "source-failed", "storage-failed",
  "private-not-configured", "requires-invalid", "link-not-private",
];
const LINK_REFUSALS: readonly PhisCdnLinkRefusalV1[] = [
  "not-configured", "invalid-key", "name-not-yours", "key-taken", "busy", "host-not-allowed", "content-type-refused", "too-large",
  "requires-invalid", "link-not-private",
];

type ImportFailure = { refusal: PhisCdnImportRefusalV1; message: string };

/** What stopped an import, which decides whether its row is kept for a later call or ended. */
export type PhisCdnImportCause =
  | { kind: "aborted" | "source-reset" | "storage" | "unexpected" | "refused" }
  | { kind: "outbound"; code: PhisOutboundFailure }
  | { kind: "source-status"; status: number };

/** Whether the same request may succeed later without anything having changed. */
export function isPhisCdnImportCauseTemporary(cause: PhisCdnImportCause) {
  if (cause.kind === "outbound") {
    return cause.code === "network" || cause.code === "dns-failed" || cause.code === "timeout" || cause.code === "aborted";
  }
  if (cause.kind === "source-status") return cause.status === 408 || cause.status === 429 || cause.status >= 500;
  return cause.kind !== "refused" && cause.kind !== "unexpected";
}

/**
 * Whether a thrown error of the storage, its Provider or the database may not happen again: a connection
 * that broke, a time limit, a 408, 429 or 5xx. Anything else -- a programming error, a certificate, a
 * refusal -- will be so again.
 */
export function isPhisCdnImportErrorTemporary(error: unknown) {
  if (!(error instanceof Error) || error instanceof TypeError || error instanceof RangeError
    || error instanceof ReferenceError || error instanceof SyntaxError) return false;
  const { code = "", $metadata } = error as Error & { code?: string; $metadata?: { httpStatusCode?: number } };
  if (/certificate/iu.test(error.message) || /CERT|TLS/u.test(code)) return false;
  const status = $metadata?.httpStatusCode;
  if (status !== undefined) {
    return status === 408 || status === 429 || status >= 500 || error.name === "NoSuchUpload" || error.name === "RequestTimeout";
  }
  // PostgreSQL's classes for a lost connection, a rolled back transaction, no resources and a shutdown.
  return error.name === "TimeoutError" || NETWORK_ERROR_CODES.has(code) || /^(?:08|40|53|57)[0-9A-Z]{3}$/u.test(code)
    || /Connection terminated/iu.test(error.message);
}

/** `Content-Range: bytes <start>-<end>/<total>`; null where it is anything else, `*` for the total included. */
export function readPhisCdnContentRange(value: string | undefined) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(value?.trim() ?? "");
  return match ? { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) } : null;
}

/** The first of the parts `1..count` that is not held; null where all are. */
export function findPhisCdnMissingPart(count: number, held: { has(partNumber: number): boolean }) {
  for (let partNumber = 1; partNumber <= count; partNumber++) {
    if (!held.has(partNumber)) return partNumber;
  }
  return null;
}

class ImportStop extends Error {
  readonly failure: ImportFailure;
  readonly reason: PhisCdnImportCause;

  constructor(failure: ImportFailure, reason: PhisCdnImportCause = { kind: "refused" }) {
    super(failure.message);
    this.failure = failure;
    this.reason = reason;
  }
}

/** The upload row is another worker's now, or has ended: nothing of it may be touched. */
class ImportFenced extends Error {}

/**
 * Reads the source from the start of part `firstPart` into parts and sends those not held, at most
 * `PHIS_CDN_IMPORT_PART_CONCURRENCY` at once; answers the SHA-256 of what it read, the whole file's only
 * where `firstPart` is 1. No send is left running when it answers or throws.
 */
async function streamImportParts(input: {
  body: AsyncIterable<Buffer>;
  sizeBytes: number;
  partSizeBytes: number;
  firstPart: number;
  held: { has(partNumber: number): boolean };
  send: (partNumber: number, bytes: Buffer) => Promise<void>;
}) {
  const whole = createHash("sha256");
  const inFlight = new Set<Promise<void>>();
  let failure: unknown = null;
  let partNumber = input.firstPart - 1;
  let received = partNumber * input.partSizeBytes;
  let pending: Buffer[] = [];
  let pendingBytes = 0;

  const dispatch = async (bytes: Buffer) => {
    partNumber += 1;
    if (input.held.has(partNumber)) return;
    const task: Promise<void> = input.send(partNumber, bytes)
      .catch((error: unknown) => { failure ??= error; })
      .finally(() => { inFlight.delete(task); });
    inFlight.add(task);
    if (inFlight.size >= PHIS_CDN_IMPORT_PART_CONCURRENCY) await Promise.race(inFlight);
    if (failure) throw failure;
  };

  try {
    for await (const chunk of input.body) {
      received += chunk.length;
      if (received > input.sizeBytes) {
        throw new ImportStop({ refusal: "size-mismatch", message: `The source sent more than the ${input.sizeBytes} bytes it stated.` });
      }
      whole.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(input.partSizeBytes - pendingBytes, chunk.length - offset);
        pending.push(chunk.subarray(offset, offset + take));
        pendingBytes += take;
        offset += take;
        if (pendingBytes === input.partSizeBytes) {
          const bytes = Buffer.concat(pending, pendingBytes);
          pending = [];
          pendingBytes = 0;
          await dispatch(bytes);
        }
      }
    }
    if (received !== input.sizeBytes) {
      throw new ImportStop({ refusal: "size-mismatch", message: `The source sent ${received} bytes, not the ${input.sizeBytes} it stated.` });
    }
    if (pendingBytes > 0) await dispatch(Buffer.concat(pending, pendingBytes));
  } finally {
    await Promise.all(inFlight);
  }
  if (failure) throw failure;
  return whole.digest("hex");
}

/** A source that ignores `Range` sends the whole file: the first `bytes` of it are read and dropped. */
async function* dropLeadingBytes(body: AsyncIterable<Buffer>, bytes: number) {
  let left = bytes;
  for await (const chunk of body) {
    if (left >= chunk.length) {
      left -= chunk.length;
      continue;
    }
    yield left > 0 ? chunk.subarray(left) : chunk;
    left = 0;
  }
  if (left > 0) {
    throw new ImportStop({ refusal: "size-mismatch", message: `The source ended ${left} bytes short of the ${bytes} to be skipped.` });
  }
}

async function readWhole(body: AsyncIterable<Buffer>, sizeBytes: number) {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of body) {
    received += chunk.length;
    if (received > sizeBytes) {
      throw new ImportStop({ refusal: "size-mismatch", message: `The source sent more than the ${sizeBytes} bytes it stated.` });
    }
    chunks.push(chunk);
  }
  if (received !== sizeBytes) {
    throw new ImportStop({ refusal: "size-mismatch", message: `The source sent ${received} bytes, not the ${sizeBytes} it stated.` });
  }
  return Buffer.concat(chunks, received);
}

/**
 * `cdn-publish:v1.import`: Core fetches the source under the stage's import policy, uploads it to
 * `<name>/<version>/<file>` and records it with origin `addon` -- or answers why not. Idempotent: the
 * key published by this Add-on with the same SHA-256 (or, where the source states none, the same size
 * and address) answers `Already` without fetching anything.
 *
 * An import with a stated SHA-256 and more than one part that stops for a temporary cause keeps its row,
 * its reservation and its parts; the next call for the same file sends what is missing and records it only
 * after the assembled object, read back from the bucket, has that SHA-256.
 */
export async function importPhisCdnFile(
  pool: Pool,
  target: PhisCdnTarget | null,
  request: PhisCdnImportRequestV1,
  caller: PhisCdnAddonCaller,
  options: { signal?: AbortSignal } = {},
): Promise<PhisCdnImportResultV1> {
  const { os, arch, access: asked } = readRequestShape(request, false);
  const refuse = (refusal: PhisCdnImportRefusalV1, message: string, key: string | null): PhisCdnImportResultV1 => {
    caller.onRefusal?.({ code: refusal, message, key });
    return { ok: false, refusal, message };
  };
  let checked: Awaited<ReturnType<typeof checkAddonRequest>>;
  let access: PhisCdnResolvedAccess;
  try {
    checked = await checkAddonRequest(pool, target, request, caller);
    access = await resolvePhisCdnAccess(pool, checked.target, asked);
    refuseDisabled(access.bucket);
  } catch (error) {
    const refusal = asRefusal(error, IMPORT_REFUSALS, "storage-failed");
    if (!refusal) throw error;
    return refuse(refusal.code, refusal.message, null);
  }
  const { parts, contentType } = checked;
  const cdn = checked.target;
  const bucket = access.bucket;

  const existing = await readSiteCdnFile(pool, cdn.siteId, parts.key, { includeWithdrawn: true });
  if (existing) {
    const same = !isPhisCdnFileLinked(existing) && (existing.flags & PhisCdnFileFlags.Withdrawn) === 0
      && (existing.flags & PhisCdnFileFlags.Private) === access.stateFlags
      && (request.sha256 !== null
        ? existing.sha256 === request.sha256
        : Number(existing.size_bytes) === request.sizeBytes && existing.source_url === request.url
          && existing.origin_addon_id === caller.addonId);
    if (same) return { ok: true, file: presentPhisCdnFile(existing, cdn.cdn.publicBaseUrl), flags: PhisCdnPublishResultFlags.Already };
    return refuse("key-taken", `${parts.key} is published with other bytes, or was and has been withdrawn. A key is written once.`, parts.key);
  }

  const partSizeBytes = resolvePhiMediaUploadPartSizeBytes(request.sizeBytes);
  const multipart = request.sizeBytes > partSizeBytes;
  const partCount = multipart ? resolvePhiMediaUploadPartCount(request.sizeBytes) : 1;
  // Without a stated hash a changed source would make a mixed file unnoticed; one part has nothing to carry on.
  const resumable = request.sha256 !== null && multipart;
  const ttlMs = resumable ? PHIS_CDN_IMPORT_RESUME_TTL_MS : PHIS_CDN_IMPORT_TTL_MS;
  const fileFlags = encodePhisCdnPlatformFlags(os, arch) | access.stateFlags;
  const newToken = () => randomUUID().replace(/-/gu, "") + randomUUID().replace(/-/gu, "");

  // The open row is asked before the bucket: an object at the key may be what an interrupted import left.
  let upload: SiteCdnUploadRecord | null = null;
  let resumed = false;
  const open = await readOpenSiteCdnUpload(pool, cdn.siteId, parts.key);
  if (open) {
    const claimed = await claimSiteCdnImport(pool, {
      token: open.token, newToken: newToken(), lapseMs: PHIS_CDN_IMPORT_LAPSE_MS, sourceUrl: request.url, ttlMs,
    });
    if (!claimed) return refuse("busy", `An upload of ${parts.key} is open elsewhere.`, parts.key);
    if (resumable && claimed.addonId === caller.addonId && claimed.sizeBytes === request.sizeBytes
      && claimed.expectedSha256 === request.sha256 && claimed.contentType === contentType && claimed.fileFlags === fileFlags
      && claimed.partSizeBytes === partSizeBytes) {
      upload = claimed;
      resumed = true;
    } else {
      await abortPhisCdnUpload(pool, cdn, claimed, PhisCdnUploadStatusCode.Aborted, {
        code: "superseded", message: "An interrupted import that cannot be carried on was started again.",
      });
    }
  }
  if (!upload) {
    try {
      await refuseObjectPresent(bucket, parts.key);
      upload = await openReservedSiteCdnUpload(pool, {
        token: newToken(),
        siteId: cdn.siteId,
        key: parts.key,
        name: parts.name,
        version: parts.version,
        fileName: parts.fileName,
        sizeBytes: request.sizeBytes,
        contentType,
        partSizeBytes,
        partSha256: null,
        expectedSha256: request.sha256,
        fileFlags,
        origin: PhisCdnFileOrigin.Addon,
        actorUserId: null,
        addonId: caller.addonId,
        sourceUrl: request.url,
        providerUploadId: null,
        ttlMs,
      });
    } catch (error) {
      const refusal = asRefusal(error, IMPORT_REFUSALS, "storage-failed");
      if (!refusal) throw error;
      return refuse(refusal.code, refusal.message, parts.key);
    }
  }
  if (!upload) return refuse("busy", `An upload of ${parts.key} is open elsewhere.`, parts.key);
  const row = upload;
  const token = row.token;

  // The heartbeat: while it runs the row is this worker's; a refused renewal stops the worker.
  const fence = new AbortController();
  let fenced = false;
  const signal = options.signal ? AbortSignal.any([options.signal, fence.signal]) : fence.signal;
  const beat = async () => {
    if (!fenced && !await renewSiteCdnUpload(pool, token, ttlMs)) {
      fenced = true;
      fence.abort();
    }
  };
  let beating: Promise<void> = Promise.resolve();
  const timer = setInterval(() => { beating = beat().catch(() => {}); }, PHIS_CDN_UPLOAD_HEARTBEAT_INTERVAL_MS);
  /** No renewal may follow a park: it would read as a worker again. */
  const stopBeating = async () => {
    clearInterval(timer);
    await beating;
  };
  const requireOwnership = async () => {
    await beat();
    if (fenced) throw new ImportFenced();
  };

  /** The parts the assembly holds, those of an earlier worker and those sent now. */
  const held = new Map<number, string>();
  const busy = () => refuse("busy", `The import of ${parts.key} was taken over or ended elsewhere.`, parts.key);
  /** An object may lie at the key that nobody has hashed: an assembly with another worker's parts was completed. */
  let unverified = false;
  /** Parks the row where the import can be carried on later, ends it otherwise; false where it is not ours to park. */
  const settle = async (failure: ImportFailure, reason: PhisCdnImportCause) => {
    await stopBeating();
    if (fenced) return false;
    const why = { code: failure.refusal, message: failure.message };
    if (resumable && isPhisCdnImportCauseTemporary(reason)) {
      // Unchecked bytes do not stay public until the next call; only the row's owner may delete at its key.
      if (unverified) {
        if (!await renewSiteCdnUpload(pool, token, ttlMs)) return false;
        await bucket.storage.deleteObject(parts.key).catch(() => false);
      }
      if (!await parkSiteCdnImport(pool, token, why, PHIS_CDN_IMPORT_RESUME_TTL_MS)) return false;
      caller.onInterrupted?.({
        key: parts.key, reason: failure.refusal, message: failure.message, partsHeld: held.size, partsTotal: partCount,
      });
      return true;
    }
    const status = reason.kind === "aborted" ? PhisCdnUploadStatusCode.Aborted : PhisCdnUploadStatusCode.Failed;
    // False where the row was ended elsewhere meanwhile; then nothing is given back or deleted here.
    return await abortPhisCdnUpload(pool, cdn, row, status, why);
  };
  const stop = async (failure: ImportFailure, reason: PhisCdnImportCause = { kind: "refused" }) =>
    await settle(failure, reason) ? refuse(failure.refusal, failure.message, parts.key) : busy();

  let response: Awaited<ReturnType<typeof fetchPhisOutbound>> | null = null;
  /** The source from byte `offset` on. */
  const openSource = async (offset: number): Promise<AsyncIterable<Buffer>> => {
    response = await fetchPhisOutbound(request.url, buildPhisCdnImportPolicy(caller.importHosts), {
      signal,
      headers: { accept: "*/*", ...(offset > 0 ? { range: `bytes=${offset}-` } : {}) },
      ...(caller.outbound ?? {}),
    });
    const { status, url, headers } = response;
    const sizeMismatch = (message: string) => new ImportStop({ refusal: "size-mismatch", message });
    if (offset > 0 && status === 416) throw sizeMismatch(`${url} has no byte ${offset} of the ${request.sizeBytes} it stated.`);
    if (status !== 200 && !(offset > 0 && status === 206)) {
      throw new ImportStop({ refusal: "source-failed", message: `${url} answered ${status}.` }, { kind: "source-status", status });
    }
    if (isPhisOutboundHtml(headers)) {
      throw new ImportStop({ refusal: "content-type-refused", message: `${url} answered a page (text/html), not a file.` });
    }
    const body = response.body as AsyncIterable<Buffer>;
    if (status === 206) {
      const range = readPhisCdnContentRange(headers["content-range"]);
      if (range && range.total !== request.sizeBytes) throw sizeMismatch(`${url} states ${range.total} bytes, not ${request.sizeBytes}.`);
      if (!range || range.start !== offset || range.end !== request.sizeBytes - 1) {
        throw new ImportStop({ refusal: "source-failed", message: `${url} did not answer the range from byte ${offset} it was asked for.` });
      }
      return body;
    }
    const declared = headers["content-length"];
    if (declared !== undefined && Number(declared) !== request.sizeBytes) {
      throw sizeMismatch(`${url} states ${declared} bytes, not ${request.sizeBytes}.`);
    }
    return offset > 0 ? dropLeadingBytes(body, offset) : body;
  };
  const checksumMismatch = (of: string, sha256: string) => new ImportStop({
    refusal: "checksum-mismatch", message: `${of} hash to ${sha256}, not ${request.sha256}.`,
  });
  const notHeld = () => `The storage does not hold ${request.sizeBytes} bytes at ${parts.key}.`;

  try {
    const verifies = phisCdnVerifiesSha256(bucket.profile);
    const expiresAt = () => new Date(Date.now() + PRESIGN_TTL_MS).toISOString();
    let sha256: string;
    if (!multipart) {
      const bytes = await readWhole(await openSource(0), request.sizeBytes);
      sha256 = createHash("sha256").update(bytes).digest("hex");
      if (request.sha256 !== null && sha256 !== request.sha256) throw checksumMismatch("The source's bytes", sha256);
      const plan = await bucket.storage.createUploadPlan({
        token,
        storageKey: parts.key,
        contentType,
        sizeBytes: request.sizeBytes,
        expiresAt: expiresAt(),
        proxyUploadUrl: "",
        ...(verifies ? { checksum: { algorithm: "sha256" as const, value: sha256 } } : {}),
      });
      if (plan.kind !== "presigned-put") {
        return await stop({ refusal: "storage-failed", message: `Storage Profile "${bucket.profile.key}" offers no direct upload.` });
      }
      await requireOwnership();
      await withRetry(() => putPhisCdnBody({ url: plan.url, headers: plan.headers, body: bytes, length: bytes.length, signal }));
      const head = await bucket.storage.completeUpload({ storageKey: parts.key });
      if (!head || head.byteSize !== request.sizeBytes) {
        return await stop({ refusal: "storage-failed", message: notHeld() });
      }
    } else {
      let uploadId = row.providerUploadId;
      /** The assembly was completed by an earlier worker, whose record never came. */
      let assembled = false;
      const addresses = new Map<number, Extract<PhiMediaUploadPlan, { kind: "multipart-put" }>["parts"][number]>();
      const resume = (assembly: string, partNumbers: number[]) => bucket.storage.resumeUploadPlan({
        storageKey: parts.key, uploadId: assembly, contentType, sizeBytes: request.sizeBytes, expiresAt: expiresAt(), partNumbers,
      });
      if (resumed && uploadId) {
        const resumption = await resume(uploadId, []);
        if (resumption) {
          for (const part of resumption.uploaded) held.set(part.partNumber, part.eTag);
          if (held.size > 0) caller.onResumed?.({ key: parts.key, partsReused: held.size });
        } else if ((await bucket.storage.headObject(parts.key))?.byteSize === request.sizeBytes) {
          assembled = unverified = true;
          caller.onResumed?.({ key: parts.key, partsReused: partCount });
        } else {
          await abandonAssembly(bucket.storage, parts.key, uploadId);
          uploadId = row.providerUploadId = null;
        }
      }
      // Bytes of another worker are in it: only reading the object back says what they are.
      const readBack = resumed && uploadId !== null;
      if (!uploadId) {
        const plan = await bucket.storage.createUploadPlan({
          token,
          storageKey: parts.key,
          contentType,
          sizeBytes: request.sizeBytes,
          expiresAt: expiresAt(),
          proxyUploadUrl: "",
          mayAssembleFromParts: true,
        });
        if (plan.kind !== "multipart-put") {
          return await stop({ refusal: "storage-failed", message: `Storage Profile "${bucket.profile.key}" did not offer an upload in parts.` });
        }
        uploadId = row.providerUploadId = plan.uploadId;
        await setSiteCdnUploadProviderId(pool, token, uploadId);
        await requireOwnership().catch(async (error: unknown) => {
          // The row never learnt of this assembly, so whoever holds it cannot give it up.
          if (error instanceof ImportFenced) await abandonAssembly(bucket.storage, parts.key, plan.uploadId);
          throw error;
        });
        for (const part of plan.parts) addresses.set(part.partNumber, part);
      }
      const assembly = uploadId;
      /*
       * Signs the next parts from `from` unless its address is no longer the `stale` one -- somebody signed
       * it meanwhile. One at a time, so the parts in flight share a batch.
       */
      let signing: Promise<unknown> = Promise.resolve();
      const sign = (from: number, stale: unknown) => {
        const signed = signing.then(async () => {
          if (addresses.get(from) !== stale) return;
          const numbers = Array.from({ length: partCount - from + 1 }, (_unused, index) => from + index)
            .filter((partNumber) => !held.has(partNumber))
            .slice(0, PHIS_CDN_IMPORT_SIGN_BATCH);
          const resumption = await resume(assembly, numbers);
          if (!resumption) throw new PhisCdnStorageRefusal(404, "NoSuchUpload");
          for (const part of resumption.plan.parts) addresses.set(part.partNumber, part);
        });
        signing = signed.catch(() => {});
        return signed;
      };
      const send = async (partNumber: number, bytes: Buffer) => {
        if (!addresses.has(partNumber)) await sign(partNumber, undefined);
        await requireOwnership();
        const put = () => {
          const address = addresses.get(partNumber);
          if (!address) throw new Error(`The storage named no address for part ${partNumber}.`);
          return putPhisCdnBody({ url: address.url, headers: address.headers, body: bytes, length: bytes.length, signal });
        };
        // A storage that answers and hangs up before the body is through may show as a broken pipe instead
        // of its refusal.
        const brokenPipe = (error: unknown) => ["EPIPE", "ECONNRESET"].includes((error as NodeJS.ErrnoException).code ?? "");
        const used = addresses.get(partNumber);
        let eTag: string;
        try {
          try {
            eTag = await withRetry(put, PART_ATTEMPTS, brokenPipe);
          } catch (error) {
            // Addresses are signed for a while only, and a slow import outlives it: signed again, sent once more.
            if (signal.aborted || !(brokenPipe(error) || (error instanceof PhisCdnStorageRefusal && error.addressRefused))) throw error;
            await sign(partNumber, used);
            eTag = await put();
          }
        } catch (error) {
          // A broken connection to the storage is not to be read as the source's.
          if (signal.aborted || error instanceof PhisCdnStorageRefusal || !isPhisCdnImportErrorTemporary(error)) throw error;
          throw new ImportStop({ refusal: "storage-failed", message: (error as Error).message }, { kind: "storage" });
        }
        if (!eTag) throw new Error(`The storage answered part ${partNumber} without an entity tag.`);
        held.set(partNumber, eTag);
      };

      let streamed: string | null = null;
      if (!assembled) {
        const firstPart = findPhisCdnMissingPart(partCount, held);
        if (firstPart !== null) {
          streamed = await streamImportParts({
            body: await openSource((firstPart - 1) * partSizeBytes),
            sizeBytes: request.sizeBytes,
            partSizeBytes,
            firstPart,
            held,
            send,
          });
        }
        if (!readBack && request.sha256 !== null && streamed !== request.sha256) throw checksumMismatch("The source's bytes", streamed!);
        options.signal?.throwIfAborted();
        await requireOwnership();
        unverified = readBack;
        const head = await bucket.storage.completeUpload({
          storageKey: parts.key,
          completion: { uploadId: assembly, parts: sortParts([...held].map(([partNumber, eTag]) => ({ partNumber, eTag }))) },
        });
        if (!head) return await stop({ refusal: "storage-failed", message: notHeld() }, { kind: "storage" });
        if (head.byteSize !== request.sizeBytes) return await stop({ refusal: "storage-failed", message: notHeld() });
      }
      if (assembled || readBack) {
        const digest = await hashPhisCdnObject(bucket.storage, parts.key, {
          sizeBytes: request.sizeBytes,
          onProgress: () => signal.throwIfAborted(),
          progressEveryMs: 0,
        });
        if (!digest) return await stop({ refusal: "storage-failed", message: notHeld() }, { kind: "storage" });
        if (digest.sha256 !== request.sha256) throw checksumMismatch("The bytes in the storage", digest.sha256);
        sha256 = digest.sha256;
        unverified = false;
      } else {
        sha256 = streamed!;
      }
    }
    const recorded = await recordPhisCdnFile(pool, cdn, {
      parts,
      sizeBytes: request.sizeBytes,
      sha256,
      contentType,
      flags: fileFlags,
      origin: { origin: PhisCdnFileOrigin.Addon, addonId: caller.addonId, actorUserId: null, sourceUrl: request.url },
      booking: "reserved",
      uploadToken: token,
      requiredProductIds: access.productIds,
    });
    return { ok: true, file: presentPhisCdnFile(recorded, cdn.cdn.publicBaseUrl), flags: 0 };
  } catch (error) {
    if (fenced || error instanceof ImportFenced) return busy();
    if (error instanceof ImportStop) return await stop(error.failure, error.reason);
    if (options.signal?.aborted || (error instanceof PhisOutboundFetchError && error.code === "aborted")) {
      return await stop({ refusal: "source-failed", message: "The import was aborted." }, { kind: "aborted" });
    }
    if (error instanceof PhisOutboundFetchError) {
      return await stop({
        refusal: error.code === "host-not-allowed" || error.code === "address-refused" ? "host-not-allowed" : "source-failed",
        message: error.message,
      }, /certificate/iu.test(error.message) ? { kind: "refused" } : { kind: "outbound", code: error.code });
    }
    if (error instanceof PhisCdnStorageRefusal || error instanceof PhisCdnBodyLengthError) {
      return await stop(
        { refusal: "storage-failed", message: error.message },
        { kind: error instanceof PhisCdnStorageRefusal && error.temporary ? "storage" : "refused" },
      );
    }
    const refusal = asRefusal(error, IMPORT_REFUSALS, "storage-failed");
    if (refusal) return await stop({ refusal: refusal.code, message: refusal.message });
    // The body ended in a way that is the source's: a reset connection, an idle timeout.
    if (error instanceof Error && /aborted|socket|ECONNRESET|timeout/iu.test(error.message)) {
      return await stop({ refusal: "source-failed", message: error.message }, { kind: "source-reset" });
    }
    // The error reaches the caller either way, also where ending the row fails for the same reason.
    await settle(
      { refusal: "storage-failed", message: error instanceof Error ? error.message : String(error) },
      { kind: isPhisCdnImportErrorTemporary(error) ? "storage" : "unexpected" },
    ).catch(() => false);
    throw error;
  } finally {
    await stopBeating();
    (response as Awaited<ReturnType<typeof fetchPhisOutbound>> | null)?.discard();
  }
}

/**
 * `cdn-publish:v1.link`: records `url` under the key as a link, nothing fetched and nothing stored.
 * Idempotent: the key linked with the same SHA-256 and size answers `Already`. Where the source names
 * another address for those bytes (a GitHub asset that moved), the link takes it: what a visitor gets is
 * the same file, and the old address may be gone.
 */
export async function linkPhisCdnFile(
  pool: Pool,
  target: PhisCdnTarget | null,
  request: PhisCdnLinkRequestV1,
  caller: PhisCdnAddonCaller,
): Promise<PhisCdnLinkResultV1> {
  const { os, arch, access: asked } = readRequestShape(request, true);
  const refuse = (refusal: PhisCdnLinkRefusalV1, message: string, key: string | null): PhisCdnLinkResultV1 => {
    caller.onRefusal?.({ code: refusal, message, key });
    return { ok: false, refusal, message };
  };
  // A visitor follows a link without the Site's credentials, so nothing behind one can be gated.
  if (asked.gated) return refuse("link-not-private", "A link cannot be Private: a visitor follows it without the Site's credentials.", null);
  if (asked.requires !== undefined) return refuse("requires-invalid", "`requires` belongs to a Private file; a link requires nothing.", null);
  let checked: Awaited<ReturnType<typeof checkAddonRequest>>;
  try {
    checked = await checkAddonRequest(pool, target, request, caller);
  } catch (error) {
    const refusal = asRefusal(error, LINK_REFUSALS, "invalid-key");
    if (!refusal) throw error;
    return refuse(refusal.code, refusal.message, null);
  }
  const { parts, contentType } = checked;
  const cdn = checked.target;
  const present = async (row: PhisCdnFileRow, flags: number): Promise<PhisCdnLinkResultV1> =>
    ({ ok: true, file: presentPhisCdnFile(row, cdn.cdn.publicBaseUrl), flags });

  const sameLink = (row: PhisCdnFileRow) => isPhisCdnFileLinked(row) && (row.flags & PhisCdnFileFlags.Withdrawn) === 0
    && row.sha256 === request.sha256 && Number(row.size_bytes) === request.sizeBytes;
  const takenMessage = `${parts.key} is recorded with other bytes or as a copy, or was and has been withdrawn.`;
  /** The link that is there already, at the address the source names now. */
  const already = async (row: PhisCdnFileRow): Promise<PhisCdnLinkResultV1> => {
    if (row.source_url === request.url) return await present(row, PhisCdnPublishResultFlags.Already);
    const moved = await moveSiteCdnLinkSource(pool, {
      siteId: cdn.siteId, key: parts.key, addonId: caller.addonId,
      sha256: request.sha256, sizeBytes: request.sizeBytes, sourceUrl: request.url,
    });
    const after = await readSiteCdnFile(pool, cdn.siteId, parts.key, { includeWithdrawn: true });
    // Withdrawn between the read and the move: the key is taken, as it would have been a moment later.
    if (!after || !sameLink(after)) return refuse("key-taken", takenMessage, parts.key);
    if (moved) caller.onLinkMoved?.({ key: parts.key, from: row.source_url, to: request.url });
    return await present(after, PhisCdnPublishResultFlags.Already);
  };
  const existing = await readSiteCdnFile(pool, cdn.siteId, parts.key, { includeWithdrawn: true });
  if (existing) {
    if (sameLink(existing)) return await already(existing);
    return refuse("key-taken", takenMessage, parts.key);
  }
  if (await readOpenSiteCdnUpload(pool, cdn.siteId, parts.key)) {
    return refuse("busy", `An upload of ${parts.key} is open elsewhere.`, parts.key);
  }
  try {
    const row = await recordPhisCdnFile(pool, cdn, {
      parts,
      sizeBytes: request.sizeBytes,
      sha256: request.sha256,
      contentType,
      flags: PhisCdnFileFlags.Linked | encodePhisCdnPlatformFlags(os, arch),
      origin: { origin: PhisCdnFileOrigin.Addon, addonId: caller.addonId, actorUserId: null, sourceUrl: request.url },
      booking: "none",
    });
    return await present(row, 0);
  } catch (error) {
    if (error instanceof PhisCdnPublishRefusal && error.code === "key-taken") {
      const raced = await readSiteCdnFile(pool, cdn.siteId, parts.key, { includeWithdrawn: true });
      if (raced && sameLink(raced)) return await already(raced);
      return refuse("key-taken", error.message, parts.key);
    }
    throw error;
  }
}

/** A put that is not of the contract's shape is the caller's fault, and throws; answers its bytes. */
function readPutShape(request: PhisCdnPutRequestV1) {
  const fault = (message: string): never => {
    throw new TypeError(`cdn-publish: ${message}`);
  };
  if (!request || typeof request !== "object") fault("a request must be an object.");
  for (const field of ["name", "version", "fileName"] as const) {
    if (typeof request[field] !== "string") fault(`\`${field}\` must be a string.`);
  }
  if (request.contentType !== undefined && typeof request.contentType !== "string") fault("`contentType` must be a string.");
  const body = typeof request.body === "string" ? Buffer.from(request.body, "utf8")
    : request.body instanceof Uint8Array ? Buffer.from(request.body.buffer, request.body.byteOffset, request.body.byteLength)
    : fault("`body` must be a Uint8Array or a string.");
  if (body.length === 0) fault("`body` must hold at least one byte.");
  const os = request.os ?? 0;
  const arch = request.arch ?? 0;
  if (!Number.isInteger(os) || os < 0 || (os & ~PHIS_CDN_FILE_OS_MASK) !== 0) fault("`os` holds bits PhisCdnFileOs does not name.");
  if (!Number.isInteger(arch) || arch < 0 || (arch & ~PHIS_CDN_FILE_ARCH_MASK) !== 0) fault("`arch` holds bits PhisCdnFileArch does not name.");
  return { body, os, arch, access: readPhisCdnAccessShape(request) };
}

const PUT_REFUSALS: readonly PhisCdnPutRefusalV1[] = [
  "not-configured", "invalid-key", "name-not-yours", "key-taken", "busy", "content-type-refused", "too-large", "quota-exceeded", "storage-failed",
  "private-not-configured", "requires-invalid",
];

/**
 * `cdn-publish:v1.put`: bytes the Add-on generated itself, stored at `<name>/<version>/<file>` and recorded
 * with origin `addon` and no source address. The checks of an import but the host list, which has nothing
 * to check: the key, the type, the name held by nobody else, at most `PHIS_CDN_PUT_MAX_BYTES` and the
 * Site's largest object, the Site Space's quota. Core hashes the bytes. One body of one part (16 MiB is
 * one part, `PHIS_MEDIA_UPLOAD_PART_SIZE_BYTES`), sent as an import's small file is, with the upload row as
 * the key's lock and the reservation's record, so the prune job ends a put whose instance died.
 * Idempotent: the key holding the same SHA-256 answers `Already` and stores nothing.
 */
export async function putPhisCdnFile(
  pool: Pool,
  target: PhisCdnTarget | null,
  request: PhisCdnPutRequestV1,
  caller: Pick<PhisCdnAddonCaller, "addonId" | "maxObjectBytes" | "onRefusal">,
): Promise<PhisCdnPutResultV1> {
  const { body, os, arch, access: asked } = readPutShape(request);
  const refuse = (refusal: PhisCdnPutRefusalV1, message: string, key: string | null): PhisCdnPutResultV1 => {
    caller.onRefusal?.({ code: refusal, message, key });
    return { ok: false, refusal, message };
  };
  const sizeBytes = body.length;
  let parts: PhisCdnKeyParts;
  let contentType: string;
  let cdn: PhisCdnTarget;
  let access: PhisCdnResolvedAccess;
  try {
    if (!target) throw new PhisCdnPublishRefusal("not-configured", "This Site has no CDN.");
    cdn = target;
    parts = readPhisCdnKeyOrRefuse(request.name, request.version, request.fileName);
    contentType = resolvePhisCdnContentTypeOrRefuse(parts.fileName, request.contentType);
    if (sizeBytes > PHIS_CDN_PUT_MAX_BYTES) {
      throw new PhisCdnPublishRefusal(
        "too-large",
        `${sizeBytes} bytes is more than the ${PHIS_CDN_PUT_MAX_BYTES} bytes a put takes; a larger file is imported from where its build put it.`,
      );
    }
    refuseTooLarge(sizeBytes, caller.maxObjectBytes);
    if (await isSiteCdnNameHeldByOthers(pool, cdn.siteId, parts.name, caller.addonId)) {
      throw new PhisCdnPublishRefusal(
        "name-not-yours",
        `The name ${parts.name} holds files of another origin; ${caller.addonId} puts only under a name that is new or wholly its own.`,
      );
    }
    access = await resolvePhisCdnAccess(pool, cdn, asked);
    refuseDisabled(access.bucket);
  } catch (error) {
    const refusal = asRefusal(error, PUT_REFUSALS, "storage-failed");
    if (!refusal) throw error;
    return refuse(refusal.code, refusal.message, null);
  }
  const sha256 = createHash("sha256").update(body).digest("hex");

  const existing = await readSiteCdnFile(pool, cdn.siteId, parts.key, { includeWithdrawn: true });
  const same = (row: PhisCdnFileRow) => !isPhisCdnFileLinked(row) && (row.flags & PhisCdnFileFlags.Withdrawn) === 0 && row.sha256 === sha256
    && (row.flags & PhisCdnFileFlags.Private) === access.stateFlags;
  const bucket = access.bucket;
  const taken = `${parts.key} is published with other bytes, or was and has been withdrawn. A key is written once: put a new version.`;
  if (existing) {
    if (same(existing)) return { ok: true, file: presentPhisCdnFile(existing, cdn.cdn.publicBaseUrl), flags: PhisCdnPublishResultFlags.Already };
    return refuse("key-taken", taken, parts.key);
  }
  try {
    await refuseObjectPresent(bucket, parts.key);
  } catch (error) {
    const refusal = asRefusal(error, PUT_REFUSALS, "storage-failed");
    if (!refusal) throw error;
    return refuse(refusal.code, refusal.message, parts.key);
  }

  const token = randomUUID().replace(/-/gu, "") + randomUUID().replace(/-/gu, "");
  let upload: SiteCdnUploadRecord | null;
  try {
    upload = await openReservedSiteCdnUpload(pool, {
      token,
      siteId: cdn.siteId,
      key: parts.key,
      name: parts.name,
      version: parts.version,
      fileName: parts.fileName,
      sizeBytes,
      contentType,
      partSizeBytes: resolvePhiMediaUploadPartSizeBytes(sizeBytes),
      partSha256: null,
      expectedSha256: sha256,
      fileFlags: encodePhisCdnPlatformFlags(os, arch) | access.stateFlags,
      origin: PhisCdnFileOrigin.Addon,
      actorUserId: null,
      addonId: caller.addonId,
      sourceUrl: null,
      providerUploadId: null,
      ttlMs: PHIS_CDN_IMPORT_TTL_MS,
    });
  } catch (error) {
    const refusal = asRefusal(error, PUT_REFUSALS, "storage-failed");
    if (!refusal) throw error;
    return refuse(refusal.code, refusal.message, parts.key);
  }
  if (!upload) return refuse("busy", `An upload of ${parts.key} is open elsewhere.`, parts.key);
  const stop = async (message: string) => {
    await abortPhisCdnUpload(pool, cdn, upload, PhisCdnUploadStatusCode.Failed, { code: "storage-failed", message });
    return refuse("storage-failed", message, parts.key);
  };

  try {
    const plan = await bucket.storage.createUploadPlan({
      token,
      storageKey: parts.key,
      contentType,
      sizeBytes,
      expiresAt: new Date(Date.now() + PRESIGN_TTL_MS).toISOString(),
      proxyUploadUrl: "",
      ...(phisCdnVerifiesSha256(bucket.profile) ? { checksum: { algorithm: "sha256" as const, value: sha256 } } : {}),
    });
    if (plan.kind !== "presigned-put") return await stop(`Storage Profile "${bucket.profile.key}" offers no direct upload.`);
    await withRetry(() => putPhisCdnBody({ url: plan.url, headers: plan.headers, body, length: sizeBytes }));
    const head = await bucket.storage.completeUpload({ storageKey: parts.key });
    if (!head || head.byteSize !== sizeBytes) {
      await bucket.storage.deleteObject(parts.key).catch(() => false);
      return await stop(`The storage does not hold ${sizeBytes} bytes at ${parts.key}.`);
    }
  } catch (error) {
    if (error instanceof PhisCdnStorageRefusal || error instanceof PhisCdnBodyLengthError) return await stop(error.message);
    await abortPhisCdnUpload(pool, cdn, upload, PhisCdnUploadStatusCode.Failed, {
      code: "storage-failed", message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  try {
    const row = await recordPhisCdnFile(pool, cdn, {
      parts,
      sizeBytes,
      sha256,
      contentType,
      flags: upload.fileFlags,
      origin: { origin: PhisCdnFileOrigin.Addon, addonId: caller.addonId, actorUserId: null, sourceUrl: null },
      booking: "reserved",
      uploadToken: token,
      requiredProductIds: access.productIds,
    });
    return { ok: true, file: presentPhisCdnFile(row, cdn.cdn.publicBaseUrl), flags: 0 };
  } catch (error) {
    // Ending the upload removes the object unless the key was recorded after all -- then it is somebody's.
    const refusal = asRefusal(error, PUT_REFUSALS, "storage-failed");
    await abortPhisCdnUpload(pool, cdn, upload, PhisCdnUploadStatusCode.Failed, {
      code: refusal?.code ?? "storage-failed", message: error instanceof Error ? error.message : String(error),
    });
    if (!refusal) throw error;
    return refuse(refusal.code, refusal.message, parts.key);
  }
}

/* ---------------------------------------------------------------------------------------------- */
/* Housekeeping: `cdn-uploads.prune` and `phis maintain --task cdn-uploads`                         */
/* ---------------------------------------------------------------------------------------------- */

const PRUNE_BATCH = 200;

/**
 * Ends the uploads nobody finishes: aborts the open ones whose expiry passed (their reservation back,
 * their assembly given up), takes over the `hashing` ones whose instance died and finishes them, and
 * forgets ended rows after 30 days. `openTarget` opens a Site's CDN the way the caller can -- the Server
 * through its Provider registry, the CLI through the installed artifact.
 */
export async function prunePhisCdnUploads(
  pool: Pool,
  input: {
    openTarget: (siteId: number) => Promise<PhisCdnTarget | null>;
    dryRun?: boolean;
    signal?: AbortSignal;
  },
) {
  if (input.dryRun) {
    const counts = await countSiteCdnUploadMaintenance(pool, PHIS_CDN_HASHING_LAPSE_MS, PHIS_CDN_UPLOAD_RETENTION_MS);
    return {
      cleared: counts.expired + counts.stale + counts.ended,
      detail: `${counts.expired} upload(s) ran out, ${counts.stale} stalled while hashing, ${counts.ended} ended over 30 days ago.`,
    };
  }
  const targets = new Map<number, PhisCdnTarget | null>();
  const targetOf = async (siteId: number) => {
    if (!targets.has(siteId)) targets.set(siteId, await input.openTarget(siteId).catch(() => null));
    return targets.get(siteId)!;
  };
  let aborted = 0;
  for (const upload of await listExpiredSiteCdnUploads(pool, PRUNE_BATCH)) {
    if (input.signal?.aborted) break;
    // An upload that started hashing since it was listed is left to finish.
    if (await abortPhisCdnUpload(pool, await targetOf(upload.siteId), upload, PhisCdnUploadStatusCode.Aborted, {
      code: "expired", message: "Nothing was sent for this upload before it ran out.",
    }, { from: [PhisCdnUploadStatusCode.Pending, PhisCdnUploadStatusCode.Uploading] })) aborted += 1;
  }
  let finished = 0;
  let failed = 0;
  for (const upload of await claimStaleSiteCdnUploadHashing(pool, PHIS_CDN_HASHING_LAPSE_MS, 20)) {
    if (input.signal?.aborted) break;
    const target = await targetOf(upload.siteId);
    if (!target) continue;
    const outcome = await finishPhisCdnUpload(pool, target, upload);
    if (outcome.ok) finished += 1;
    else failed += 1;
  }
  const forgotten = input.signal?.aborted ? 0 : await forgetEndedSiteCdnUploads(pool, PHIS_CDN_UPLOAD_RETENTION_MS, PRUNE_BATCH * 5);
  return {
    cleared: aborted + finished + failed + forgotten,
    detail: `${aborted} upload(s) aborted after they ran out, ${finished} finished and ${failed} failed after their hashing stalled, ` +
      `${forgotten} ended upload(s) forgotten.`,
  };
}

/** A file published by this pipeline, as `cdn:v1` answers it; for the callers that present one. */
export type PhisCdnPublishedFile = PhisCdnFileV1;
