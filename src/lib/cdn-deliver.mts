import type { Pool } from "pg";

import {
  PHIS_CDN_MINT_FLAG_MASK,
  PHIS_CDN_MINT_TTL_DEFAULT_SECONDS,
  PHIS_CDN_MINT_TTL_MAX_SECONDS,
  PHIS_CDN_MINT_TTL_MIN_SECONDS,
  PhisEntitlementStateFlag,
} from "@phis/contracts/addon";
import type {
  PhisCdnErrorCode,
  PhisCdnMintRefusalV1,
  PhisCdnMintRequestV1,
  PhisCdnMintResultV1,
  PhisProductId,
} from "@phis/contracts/addon";

import { ensureEntitlementSubject, findEntitlementSubject, findEntitlementSubjectReferenceOfUser, readEntitlementStates } from "../db/entitlements.mts";
import { insertSiteCdnGrant, readSiteCdn, readSiteCdnFile } from "../db/site-cdn.mts";
import {
  buildPhisCdnSignedUrl,
  isPhisCdnFileLinked,
  isPhisCdnFilePrivate,
  newPhisCdnMintNonce,
  PHIS_CDN_SIGNING_SECRET_PATTERN,
  phisCdnSignedUri,
  readPhisCdnKey,
  signPhisCdnAddress,
} from "./cdn-core.ts";

/*
 * `cdn-deliver:v1`: handing out a Private file of a Site's CDN as a short-lived signed address the CDN host
 * verifies (nginx `secure_link`, Apache with mod_lua). Core decides: the file's `requires` against
 * `entitlements:v1` for the subject -- the acting user's, or another one an Add-on that declared
 * `cdn.deliver.onBehalf` names. The bytes never pass Core; what Core keeps is one `site_cdn_grants` row per
 * mint, with the nonce the address carries, never the address or its signature.
 *
 * Loadable by the CLI as well as the Server: the pool and the secret reader are handed in.
 * See GROUPS_AND_STORAGE.md, "Private files".
 */

/** A refusal of the CDN capabilities thrown at the caller (`PhisCdnError`), read by its `name` and `code`. */
export function phisCdnError(code: PhisCdnErrorCode, message: string) {
  return Object.assign(new Error(message), { name: "PhisCdnError" as const, code });
}

const SUBJECT_MAX_LENGTH = 64;

/** A request that is not of the contract's shape throws `invalid_input`; answers it read. */
function readMintRequest(request: PhisCdnMintRequestV1) {
  const fault = (message: string): never => {
    throw phisCdnError("invalid_input", `cdn-deliver.mint: ${message}`);
  };
  if (!request || typeof request !== "object") fault("a request must be an object.");
  const parts = typeof request.key === "string" ? readPhisCdnKey(request.key) : null;
  if (!parts) fault("`key` must be <name>/<version>/<file>, each segment within its pattern.");
  const ttl = request.ttlSeconds ?? PHIS_CDN_MINT_TTL_DEFAULT_SECONDS;
  if (!Number.isInteger(ttl) || ttl < PHIS_CDN_MINT_TTL_MIN_SECONDS || ttl > PHIS_CDN_MINT_TTL_MAX_SECONDS) {
    fault(`\`ttlSeconds\` must be a whole number from ${PHIS_CDN_MINT_TTL_MIN_SECONDS} to ${PHIS_CDN_MINT_TTL_MAX_SECONDS}.`);
  }
  const flags = request.flags ?? 0;
  if (!Number.isInteger(flags) || flags < 0 || (flags & ~PHIS_CDN_MINT_FLAG_MASK) !== 0) fault("`flags` holds bits PhisCdnMintFlag does not name.");
  if (request.subject !== undefined
    && (typeof request.subject !== "string" || request.subject.length === 0 || request.subject.length > SUBJECT_MAX_LENGTH)) {
    fault(`\`subject\` must be an entitlement subject, 1 to ${SUBJECT_MAX_LENGTH} characters.`);
  }
  if (request.fileName !== undefined && typeof request.fileName !== "string") fault("`fileName` must be a string.");
  return { parts: parts!, ttl, flags, subject: request.subject, fileName: request.fileName };
}

export type PhisCdnMintCaller = {
  siteId: number;
  /** The Add-on whose route, job or command asks; written on the grant. */
  addonId: string;
  /** The person behind the request; null for a job, an event handler or a verified hook. */
  actorUserId: number | null;
  /** The manifest declares `cdn.deliver.onBehalf`: it may mint for a subject other than the acting user's. */
  onBehalf: boolean;
  /** Reads a `server_secrets` reference; the signing secret is read per mint, so a rotation applies at once. */
  readSecret: (reference: string) => Promise<string | null>;
  /** For tests: the clock. */
  now?: () => Date;
};

/**
 * Mints a signed address for a Private file, or answers why not. Malformed requests throw `invalid_input`;
 * what the caller could not have known is a refusal (`PhisCdnMintRefusalV1`).
 */
export async function mintPhisCdnAddress(
  pool: Pool,
  caller: PhisCdnMintCaller,
  request: PhisCdnMintRequestV1,
): Promise<PhisCdnMintResultV1> {
  const asked = readMintRequest(request);
  const refuse = (refusal: PhisCdnMintRefusalV1, message: string, requires?: readonly PhisProductId[]): PhisCdnMintResultV1 =>
    ({ ok: false, refusal, message, ...(requires ? { requires } : {}) });

  const cdn = await readSiteCdn(pool, caller.siteId);
  if (!cdn || cdn.privateStorageProfileId === null || cdn.signingSecretReference === null) {
    return refuse("not-configured", "This Site's CDN has no private bucket and no signing secret (phis cdn attach --private-profile).");
  }
  const row = await readSiteCdnFile(pool, caller.siteId, asked.parts.key);
  if (!row) return refuse("not-found", `${asked.parts.key} is not offered on this Site's CDN.`);
  if (!isPhisCdnFilePrivate(row) || isPhisCdnFileLinked(row)) {
    return refuse("not-private", `${asked.parts.key} is a public file; hand out its plain address.`);
  }
  if (asked.fileName !== undefined && asked.fileName !== row.file_name) {
    // The CDN host serves the key's own name and signs nothing else into the address, so another name
    // cannot reach the browser; saying so beats answering an address that saves under a different one.
    throw phisCdnError("invalid_input", `cdn-deliver.mint: \`fileName\` other than the file's own (${row.file_name}) is not built; leave it out.`);
  }

  let subject: string;
  if (asked.subject === undefined) {
    if (caller.actorUserId === null) {
      return refuse("subject-required", "Nobody is acting and no subject was given: answer sign-in, or name the subject the caller proved.");
    }
    subject = await ensureEntitlementSubject(pool, caller.siteId, caller.actorUserId);
  } else {
    const own = caller.actorUserId === null ? null : await findEntitlementSubjectReferenceOfUser(pool, caller.siteId, caller.actorUserId);
    if (asked.subject !== own && !caller.onBehalf) {
      return refuse("on-behalf-refused", `${caller.addonId} mints for another subject without declaring cdn.deliver.onBehalf in its manifest.`);
    }
    subject = asked.subject;
  }
  const requires = (row.requires ?? []) as PhisProductId[];
  const holder = await findEntitlementSubject(pool, caller.siteId, subject);
  const states = await readEntitlementStates(pool, { siteId: caller.siteId, subjectId: holder?.id ?? null, products: requires });
  if (requires.length === 0 || !states.some((state) => (state.flags & PhisEntitlementStateFlag.Entitled) !== 0)) {
    return refuse("not-entitled", `The subject holds none of the products ${asked.parts.key} requires.`, requires);
  }

  const secret = await caller.readSecret(cdn.signingSecretReference);
  if (!secret || !PHIS_CDN_SIGNING_SECRET_PATTERN.test(secret)) {
    return refuse("not-configured", "The CDN's signing secret is missing or unreadable; rotate it with phis cdn rotate-secret.");
  }
  const now = caller.now?.() ?? new Date();
  const mintedAt = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const expires = Math.floor(mintedAt.getTime() / 1000) + asked.ttl;
  const expiresAt = new Date(expires * 1000);
  let nonce = "";
  for (let attempt = 0; attempt < 3 && !nonce; attempt += 1) {
    const candidate = newPhisCdnMintNonce();
    if (await insertSiteCdnGrant(pool, {
      siteId: caller.siteId,
      fileId: row.id,
      subject,
      addonId: caller.addonId,
      nonce: candidate,
      flags: asked.flags,
      mintedAt,
      expiresAt,
    })) nonce = candidate;
  }
  if (!nonce) throw new Error("Three random nonces were taken on this Site; the grant could not be recorded.");
  const signature = signPhisCdnAddress({ expires, uri: phisCdnSignedUri(row.object_key), nonce, secret });
  return {
    ok: true,
    address: {
      url: buildPhisCdnSignedUrl(cdn.publicBaseUrl, row.object_key, { expires, nonce, signature }),
      expiresAt: expiresAt.toISOString(),
      via: "cdn-host",
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      contentType: row.content_type,
      fileName: row.file_name,
    },
    flags: asked.flags,
  };
}
