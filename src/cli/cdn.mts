import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Pool } from "pg";

import type { PhisMediaStorageAdapter } from "@phis/contracts/addon";
import { PhisCdnCheckObjectFlags, PhisCdnCheckReportFlags, PhisCdnFileOrigin } from "@phis/contracts/addon";

import { changeMediaSpaceUsedBytesWithDb, readSiteMediaSpaceIdWithDb } from "../db/media-space-quota.mts";
import {
  claimSiteCdnImport,
  hasOpenSiteCdnUploads,
  listOpenSiteCdnUploads,
  listSiteCdnFiles,
  listSiteCdnGrants,
  readSiteCdn,
  readSiteCdnFile,
  readSiteCdnProfile,
  replaceSiteCdnFileRequirements,
  setSiteCdnPrivate,
  sumSiteCdnStoredBytes,
  changeSiteCdnImportHost,
  type SiteCdnProfileRecord,
  type SiteCdnRecord,
  type SiteCdnUploadRecord,
} from "../db/site-cdn.mts";
import { adoptPhisCdnObjects, checkPhisCdnBucket, withdrawPhisCdnFile } from "../lib/cdn-catalogue.mts";
import {
  guessPhisCdnPlatform,
  isPhisCdnFileLinked,
  isPhisCdnFilePrivate,
  namePhisCdnPlatform,
  newPhisCdnSigningSecret,
  PHIS_CDN_SIGNING_SECRET_PATTERN,
  PhisCdnUploadStatusCode,
  phisCdnPublicUrl,
  phisCdnSigningSecretName,
  presentPhisCdnAdminFile,
  readPhisCdnArchNames,
  readPhisCdnOsNames,
  readPhisCdnImportHost,
  readPhisCdnPublicBaseUrl,
} from "../lib/cdn-core.ts";
import {
  abortPhisCdnUpload,
  PHIS_CDN_IMPORT_LAPSE_MS,
  PHIS_CDN_IMPORT_TTL_MS,
  prunePhisCdnUploads,
  publishPhisCdnFileFromDisk,
  PhisCdnPublishRefusal,
  resolvePhisCdnAccess,
  type PhisCdnTarget,
} from "../lib/cdn-publish.mts";
import { withPoolTransaction } from "../lib/db-transaction.ts";
import { PhiMediaStorageProfileFlags } from "../lib/constants/media.ts";
import { buildPhiSecretReference } from "../lib/secrets/reference.ts";
import {
  defaultPhisCdnPrivateFiles,
  PHIS_CDN_CADDY_PRIVATE_REFUSAL,
  readPhisCdnWebServerFormat,
  renderPhisCdnNginxConfig,
  renderPhisCdnSecretFile,
  renderPhisCdnWebServer,
  writePhisCdnServerFile,
  type PhisCdnPrivateHostInput,
  type PhisCdnWebServerFormat,
} from "./cdn-webserver.mts";
import { commandExists, obtainPhiCertificate, runPhiSystemCommand, type PhiCommandStep } from "./proxy.mts";
import { describePhiLinuxOnly, reloadPhiWebServer } from "./service.mts";
import { resolvePhiStorageAdapter, type StorageSecretReader } from "./storage.mts";
import type { FlagMap } from "./argv.mts";

export type { FlagMap };

/**
 * `phis cdn`: a Site's CDN, as the operator runs it.
 *
 * The bucket is a Storage Profile flagged `Cdn` (`phis storage add --cdn`), and `attach` binds it to the
 * Site with the address it is served from. `publish` puts one file there and records it, straight from
 * the file to the storage over the Provider's own upload plan -- no serving process sees the bytes, and
 * the catalogue is written by the same command that uploaded, so nothing has to poll the bucket to learn
 * what it holds. The pipeline is the one the CDN page and `cdn-publish:v1` take (`src/lib/cdn-publish.mts`);
 * this file is its operator's caller.
 *
 * A key is `<name>/<version>/<file>` and is written once. `withdraw` takes a file out of the offer and
 * keeps its key taken; `--delete` removes the bytes as well.
 *
 * See GROUPS_AND_STORAGE.md, "A Site's CDN".
 */

export type PhisCdnCommandDeps = {
  root: string;
  pool: Pool;
  readSecret: StorageSecretReader;
  /** Stores a Core secret of the Site (the private side's signing secret), sealed as `phis secret set` seals. */
  writeSecret?: (input: { reference: string; value: string; siteId: number }) => Promise<void>;
  /** Removes a Core secret; true where there was one. */
  deleteSecret?: (reference: string) => Promise<boolean>;
  /** The Provider for a Profile; the installed artifact's by default, a fake in tests. */
  adapterFor?: (profile: SiteCdnProfileRecord) => Promise<PhisMediaStorageAdapter | null>;
  /** Progress lines while a file uploads; stderr by default. */
  progress?: (line: string) => void;
};

export const NGINX_ACME_WEBROOT = "/var/www/phis-acme";

export function optional(flags: FlagMap, key: string) {
  const value = flags.get(key);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function required(flags: FlagMap, key: string) {
  const value = optional(flags, key);
  if (!value) throw new Error(`Missing --${key}.`);
  return value;
}

export async function requireSite(pool: Pool, flags: FlagMap) {
  const siteKey = required(flags, "site").toLowerCase();
  const { rows } = await pool.query<{ id: number; key: string }>(`SELECT id, key FROM phis.sites WHERE key = $1`, [siteKey]);
  if (!rows[0]) throw new Error(`Site ${siteKey} does not exist.`);
  return rows[0];
}

function readProfile(pool: Pool, siteId: number, where: { id: number } | { key: string }) {
  return readSiteCdnProfile(pool, siteId, where);
}

async function adapterOf(deps: PhisCdnCommandDeps, profile: SiteCdnProfileRecord) {
  const adapter = deps.adapterFor
    ? await deps.adapterFor(profile)
    : await resolvePhiStorageAdapter(deps.root, profile.providerId, profile.config, profile.secretReference, deps.readSecret);
  if (!adapter) throw new Error(`Storage Profile "${profile.key}" is Core's Local storage, which cannot hold a CDN.`);
  return adapter;
}

/** The private bucket of a CDN opened, or null where it has none. */
async function openPrivateBucket(deps: PhisCdnCommandDeps, siteId: number, cdn: SiteCdnRecord) {
  if (cdn.privateStorageProfileId === null) return null;
  const profile = await readProfile(deps.pool, siteId, { id: cdn.privateStorageProfileId });
  if (!profile) throw new Error(`The CDN names private Storage Profile #${cdn.privateStorageProfileId}, which is gone.`);
  return { profile, storage: await adapterOf(deps, profile) };
}

/** A Site's CDN opened for the pipeline, by id; null where it has none. What `phis maintain` opens. */
export async function openPhisCdnTargetForCli(deps: PhisCdnCommandDeps, siteId: number): Promise<PhisCdnTarget | null> {
  const { rows } = await deps.pool.query<{ key: string }>(`SELECT key FROM phis.sites WHERE id = $1`, [siteId]);
  const cdn = await readSiteCdn(deps.pool, siteId);
  if (!rows[0] || !cdn) return null;
  const profile = await readProfile(deps.pool, siteId, { id: cdn.storageProfileId });
  if (!profile) return null;
  return {
    siteId, siteKey: rows[0].key, cdn, profile, storage: await adapterOf(deps, profile),
    private: await openPrivateBucket(deps, siteId, cdn),
  };
}

/** The Site, its CDN, the Profile behind it and the Provider for that Profile, and the private bucket where there is one. */
async function openCdn(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  const cdn = await readSiteCdn(deps.pool, site.id);
  if (!cdn) throw new Error(`Site ${site.key} has no CDN. Attach one first: phis cdn attach --site ${site.key} --profile <key> --public-base-url <url>.`);
  const profile = await readProfile(deps.pool, site.id, { id: cdn.storageProfileId });
  if (!profile) throw new Error(`The CDN of ${site.key} names Storage Profile #${cdn.storageProfileId}, which is gone.`);
  const adapter = await adapterOf(deps, profile);
  const target: PhisCdnTarget = {
    siteId: site.id, siteKey: site.key, cdn, profile, storage: adapter, private: await openPrivateBucket(deps, site.id, cdn),
  };
  return { site, cdn, profile, adapter, target };
}

/** A Cdn Profile of the Site that may hold files: flagged Cdn, not disabled. */
async function requireCdnProfile(deps: PhisCdnCommandDeps, site: { id: number; key: string }, profileKey: string) {
  const profile = await readProfile(deps.pool, site.id, { key: profileKey });
  if (!profile) throw new Error(`Site ${site.key} has no Storage Profile "${profileKey}".`);
  if ((profile.flags & PhiMediaStorageProfileFlags.Cdn) === 0) {
    throw new Error(`Storage Profile "${profileKey}" is not a CDN Profile. Add the bucket with phis storage add --cdn.`);
  }
  if ((profile.flags & PhiMediaStorageProfileFlags.Disabled) !== 0) {
    throw new Error(`Storage Profile "${profileKey}" is disabled. Enable it first (phis storage enable).`);
  }
  return profile;
}

/** A new signing secret stored under a reference of its own: a rotation never overwrites the one in use. */
async function storeSigningSecret(deps: PhisCdnCommandDeps, site: { id: number; key: string }) {
  if (!deps.writeSecret) throw new Error("This command cannot store a secret here.");
  const reference = buildPhiSecretReference({
    owner: { kind: "core" },
    siteKey: site.key,
    name: phisCdnSigningSecretName(randomBytes(6).toString("hex")),
  });
  const value = newPhisCdnSigningSecret();
  await deps.writeSecret({ reference, value, siteId: site.id });
  return { reference, value };
}

/*
 * Delivery check: one small object under a key no publish can produce (a dotted first segment), fetched
 * through the public address and removed again. A host that does not deliver yet -- DNS still missing,
 * no certificate -- is a finding, not a failure, so the CDN can be attached before its host exists.
 */
async function checkDelivery(adapter: PhisMediaStorageAdapter, publicBaseUrl: string) {
  const key = `.phis-cdn-probe/${randomUUID()}.txt`;
  const body = `phis cdn probe ${randomUUID()}\n`;
  await adapter.putObject({ storageKey: key, body: Buffer.from(body), contentType: "text/plain" });
  try {
    const url = phisCdnPublicUrl(publicBaseUrl, key);
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: "follow" });
    const text = await response.text();
    if (response.ok && text === body) return { delivers: true as const, finding: null };
    return { delivers: false as const, finding: `${url} answered ${response.status}${response.ok ? " with other bytes" : ""}.` };
  } catch (error) {
    return { delivers: false as const, finding: `${publicBaseUrl} did not answer: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    await adapter.deleteObject(key).catch(() => false);
  }
}

export async function attachCdn(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  const profileKey = required(flags, "profile");
  const publicBaseUrl = readPhisCdnPublicBaseUrl(required(flags, "public-base-url"));
  const profile = await requireCdnProfile(deps, site, profileKey);
  const privateKey = optional(flags, "private-profile");
  const privateProfile = privateKey === undefined ? null : await requireCdnProfile(deps, site, privateKey);
  if (privateProfile) {
    if (privateProfile.id === profile.id) throw new Error("--private-profile must be another bucket than --profile: a prefix in one bucket is not private.");
    const path = new URL(publicBaseUrl).pathname;
    if (path !== "/" && path !== "") {
      throw new Error(`A CDN with a private bucket is served from a host's root; ${publicBaseUrl} has a path, and ${"/.p/"} would not be its own.`);
    }
  }
  const existing = await readSiteCdn(deps.pool, site.id);
  if (existing && existing.privateStorageProfileId !== null && privateProfile && existing.privateStorageProfileId !== privateProfile.id) {
    const gated = await listSiteCdnFiles(deps.pool, site.id, { limit: 1, includeWithdrawn: true, access: "private" });
    if (gated.length > 0) throw new Error(`The CDN of ${site.key} holds Private files in another private bucket. A key is written once; they cannot move.`);
  }
  if (existing && existing.storageProfileId !== profile.id) {
    const offered = await listSiteCdnFiles(deps.pool, site.id, { limit: 1 });
    if (offered.length > 0) {
      throw new Error(`The CDN of ${site.key} already offers files from another Profile. Withdraw them before moving it.`);
    }
  }
  const adapter = await adapterOf(deps, profile);
  if (privateProfile) await adapterOf(deps, privateProfile);
  if (existing?.privateStorageProfileId != null && !privateProfile) {
    const path = new URL(publicBaseUrl).pathname;
    if (path !== "/" && path !== "") throw new Error(`The CDN of ${site.key} has a private bucket, so it is served from a host's root; ${publicBaseUrl} has a path.`);
  }
  await deps.pool.query(
    `INSERT INTO phis.site_cdns (site_id, storage_profile_id, public_base_url) VALUES ($1, $2, $3)
     ON CONFLICT (site_id) DO UPDATE SET storage_profile_id = EXCLUDED.storage_profile_id,
       public_base_url = EXCLUDED.public_base_url, updated_at = NOW()`,
    [site.id, profile.id, publicBaseUrl],
  );
  // The private side: the bucket, and a signing secret where the CDN has none yet; an existing one is kept.
  let secretCreated = false;
  if (privateProfile) {
    let reference = existing?.signingSecretReference ?? null;
    if (!reference) {
      reference = (await storeSigningSecret(deps, site)).reference;
      secretCreated = true;
    }
    await setSiteCdnPrivate(deps.pool, { siteId: site.id, privateStorageProfileId: privateProfile.id, signingSecretReference: reference });
  }
  const after = (await readSiteCdn(deps.pool, site.id))!;
  const privateKeyNow = after.privateStorageProfileId === null
    ? null
    : (await readProfile(deps.pool, site.id, { id: after.privateStorageProfileId }))?.key ?? null;
  return {
    ok: true,
    action: "cdn.attach" as const,
    site: site.key,
    profile: profile.key,
    publicBaseUrl,
    privateProfile: privateKeyNow,
    signsAddresses: after.privateStorageProfileId !== null && after.signingSecretReference !== null,
    secretCreated,
    delivery: await checkDelivery(adapter, publicBaseUrl),
  };
}

/**
 * Ends the imports nobody works on, parked or abandoned, which would otherwise hold a detach for as long
 * as they may be carried on. Only where nothing else is open, so a detach that is refused destroys nothing.
 * Claimed first, so a call that carries one on at the same moment keeps it.
 */
async function abortStoppedCdnImports(deps: PhisCdnCommandDeps, siteId: number) {
  const imports = await listOpenSiteCdnUploads(deps.pool, siteId);
  const stopped = (upload: SiteCdnUploadRecord) => upload.origin === PhisCdnFileOrigin.Addon && upload.sourceUrl !== null
    && upload.status !== PhisCdnUploadStatusCode.Hashing
    && (upload.heartbeatAt === null || Date.now() - Date.parse(upload.heartbeatAt) > PHIS_CDN_IMPORT_LAPSE_MS);
  if (imports.length === 0 || !imports.every(stopped)) return;
  const target = await openPhisCdnTargetForCli(deps, siteId);
  for (const upload of imports) {
    const claimed = await claimSiteCdnImport(deps.pool, {
      token: upload.token,
      newToken: randomBytes(32).toString("hex"),
      lapseMs: PHIS_CDN_IMPORT_LAPSE_MS,
      sourceUrl: upload.sourceUrl!,
      ttlMs: PHIS_CDN_IMPORT_TTL_MS,
    });
    if (!claimed) continue;
    await abortPhisCdnUpload(deps.pool, target, claimed, PhisCdnUploadStatusCode.Aborted, {
      code: "detached", message: "Ended by phis cdn detach.",
    });
  }
}

export async function detachCdn(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  const cdn = await readSiteCdn(deps.pool, site.id);
  if (!cdn) throw new Error(`Site ${site.key} has no CDN.`);
  const offered = await listSiteCdnFiles(deps.pool, site.id, { limit: 1 });
  if (offered.length > 0) throw new Error(`The CDN of ${site.key} still offers files. Withdraw them first.`);
  await abortStoppedCdnImports(deps, site.id);
  if (await hasOpenSiteCdnUploads(deps.pool, site.id)) {
    throw new Error(`The CDN of ${site.key} has uploads open. Abort them on the CDN page, or wait for cdn-uploads.prune.`);
  }
  // The rows of withdrawn files go with it, and with them the record of which keys were taken. The bytes
  // their copies still hold leave the Site Space's count with them: the bucket is no longer the Site's.
  await withPoolTransaction(deps.pool, async (client) => {
    const stored = await sumSiteCdnStoredBytes(client, site.id);
    const spaceId = await readSiteMediaSpaceIdWithDb(client, site.id);
    if (spaceId !== null && stored > 0) await changeMediaSpaceUsedBytesWithDb(client, { spaceId, delta: -stored });
    await client.query(`DELETE FROM phis.site_cdns WHERE site_id = $1`, [site.id]);
  });
  // The signing secret signs nothing once the CDN is gone.
  const secretRemoved = cdn.signingSecretReference !== null && deps.deleteSecret
    ? await deps.deleteSecret(cdn.signingSecretReference)
    : false;
  return { ok: true, action: "cdn.detach" as const, site: site.key, secretRemoved };
}

/** `--requires a,b` as product ids, in the order given; undefined where it is not given. */
function readRequires(flags: FlagMap) {
  const value = optional(flags, "requires");
  if (value === undefined) return undefined;
  return value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/** `--os`/`--arch` as stated, else what the file name makes obvious (`guessPhisCdnPlatform`). */
function readPlatform(flags: FlagMap, fileName: string) {
  const guessed = guessPhisCdnPlatform(fileName);
  const os = optional(flags, "os");
  const arch = optional(flags, "arch");
  return {
    os: os === undefined ? guessed.os : readPhisCdnOsNames(os),
    arch: arch === undefined ? guessed.arch : readPhisCdnArchNames(arch),
  };
}

export async function publishCdnFile(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const progress = deps.progress ?? ((line: string) => process.stderr.write(`${line}\n`));
  const { site, target } = await openCdn(deps, flags);
  const file = path.resolve(required(flags, "file"));
  const fileName = optional(flags, "as") ?? path.basename(file);
  const platform = readPlatform(flags, fileName);
  const gated = flags.get("private") === true;
  const requires = readRequires(flags);
  if (!gated && requires !== undefined) throw new Error("--requires belongs to --private: a public file requires nothing.");
  if (gated && requires === undefined) throw new Error("--private needs --requires <product>[,<product>]: the products one of which a person must hold.");
  const published = await publishPhisCdnFileFromDisk(deps.pool, target, {
    private: gated ? { requires: requires! } : null,
    root: deps.root,
    file,
    name: required(flags, "name"),
    version: required(flags, "version"),
    fileName,
    ...(optional(flags, "content-type") ? { contentType: optional(flags, "content-type") } : {}),
    os: platform.os,
    arch: platform.arch,
    progress,
  });
  return {
    ok: true,
    action: "cdn.publish" as const,
    site: site.key,
    file: published.file,
    platform: namePhisCdnPlatform(published.file.os, published.file.arch),
    verified: published.verified,
  };
}

export async function listCdnFiles(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  const cdn = await readSiteCdn(deps.pool, site.id);
  if (!cdn) throw new Error(`Site ${site.key} has no CDN.`);
  const profile = await readProfile(deps.pool, site.id, { id: cdn.storageProfileId });
  const access = optional(flags, "access") ?? "all";
  if (access !== "public" && access !== "private" && access !== "all") throw new Error(`--access "${access}" is not one of: public, private, all.`);
  const rows = await listSiteCdnFiles(deps.pool, site.id, {
    name: optional(flags, "name") ?? null,
    includeWithdrawn: flags.get("withdrawn") === true,
    all: true,
    access,
  });
  return {
    ok: true,
    action: "cdn.list" as const,
    site: site.key,
    profile: profile?.key ?? null,
    publicBaseUrl: cdn.publicBaseUrl,
    files: rows.map((row) => {
      const file = presentPhisCdnAdminFile(row, cdn.publicBaseUrl);
      return {
        ...file,
        withdrawn: file.state !== "offered",
        deleted: file.state === "deleted",
        private: isPhisCdnFilePrivate(row),
        platform: namePhisCdnPlatform(file.os, file.arch),
      };
    }),
  };
}

export async function withdrawCdnFile(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const { site, target } = await openCdn(deps, flags);
  const key = required(flags, "key");
  const remove = flags.get("delete") === true;
  const outcome = await withdrawPhisCdnFile(deps.pool, target, key, { remove });
  const linked = isPhisCdnFileLinked(outcome.row);
  return {
    ok: true,
    action: "cdn.withdraw" as const,
    site: site.key,
    key,
    alreadyWithdrawn: outcome.flags !== 0,
    deleted: outcome.deleted,
    note: remove
      ? linked
        ? "The link is deleted; its source keeps the file, which was never in the bucket."
        : "The bytes are gone from the bucket. A cache in front of the CDN may serve them until it expires."
      : "The file is no longer offered; a link already handed out keeps working. --delete removes the bytes.",
  };
}

/** Bucket against catalogue: what lies there unrecorded, what is recorded and gone, and sizes that disagree. */
export async function checkCdn(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const { site, target } = await openCdn(deps, flags);
  let report = await checkPhisCdnBucket(deps.pool, target);
  let adopted: string[] = [];
  if (flags.get("adopt") === true) {
    const adoptable = report.unrecorded.filter((entry) => (entry.flags & PhisCdnCheckObjectFlags.Adoptable) !== 0).map((entry) => entry.key);
    if (adoptable.length > 0) {
      adopted = (await adoptPhisCdnObjects(deps.pool, target, adoptable)).adopted;
      report = await checkPhisCdnBucket(deps.pool, target);
    }
  }
  return {
    ok: (report.flags & PhisCdnCheckReportFlags.Consistent) !== 0,
    action: "cdn.check" as const,
    site: site.key,
    ...report,
    adopted,
  };
}

/** `phis maintain --task cdn-uploads`: the Core job's run, with the stores reached the CLI's way. */
export function prunePhisCdnUploadsForCli(deps: PhisCdnCommandDeps, options: { dryRun: boolean }) {
  return prunePhisCdnUploads(deps.pool, {
    dryRun: options.dryRun,
    openTarget: (siteId) => openPhisCdnTargetForCli(deps, siteId),
  });
}

export function readUpstream(flags: FlagMap) {
  const upstream = required(flags, "upstream");
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    throw new Error(`--upstream "${upstream}" is not a URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--upstream must be http or https.");
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("--upstream takes an origin, without a path.");
  return url.origin;
}

export function writeNginx(host: string, content: string) {
  if (process.platform === "win32") {
    throw new Error(describePhiLinuxOnly("Writing the CDN's nginx site (--write)"));
  }
  if (!existsSync("/etc/nginx/sites-available") || !commandExists("nginx")) {
    throw new Error("nginx is not installed here. Leave out --write and place the printed file yourself.");
  }
  const available = `/etc/nginx/sites-available/${host}.conf`;
  const enabled = `/etc/nginx/sites-enabled/${host}.conf`;
  const steps: PhiCommandStep[] = [];
  mkdirSync(path.join(NGINX_ACME_WEBROOT, ".well-known", "acme-challenge"), { recursive: true, mode: 0o755 });
  writeFileSync(available, content, { mode: 0o644 });
  if (!existsSync(enabled)) {
    symlinkSync(available, enabled);
    steps.push({ command: `ln -s ${available} ${enabled}`, ok: true, output: "" });
  }
  steps.push(runPhiSystemCommand("nginx", ["-t"]));
  steps.push(reloadPhiWebServer("nginx", "reload-or-restart"));
  return { path: available, steps };
}

async function readCdnHost(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  const cdn = await readSiteCdn(deps.pool, site.id);
  if (!cdn) throw new Error(`Site ${site.key} has no CDN.`);
  const url = new URL(cdn.publicBaseUrl);
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error(`The CDN of ${site.key} is served under a path (${cdn.publicBaseUrl}); its host is not this command's to configure.`);
  }
  return { site, cdn, host: url.hostname };
}

/**
 * The private bucket's name as the storage's web port serves it -- `--private-host`, else the private
 * Profile's `bucket` -- and where the secret file (and Apache's Lua) lie. Null for a CDN without one.
 */
async function readPrivateHostInput(
  deps: PhisCdnCommandDeps,
  flags: FlagMap,
  site: { id: number; key: string },
  cdn: SiteCdnRecord,
  format: PhisCdnWebServerFormat,
  host: string,
): Promise<PhisCdnPrivateHostInput | null> {
  if (cdn.privateStorageProfileId === null) return null;
  const profile = await readProfile(deps.pool, site.id, { id: cdn.privateStorageProfileId });
  if (!profile) throw new Error(`The CDN of ${site.key} names private Storage Profile #${cdn.privateStorageProfileId}, which is gone.`);
  const stated = optional(flags, "private-host");
  const bucket = stated ?? (typeof profile.config.bucket === "string" ? profile.config.bucket : undefined);
  if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,252}$/u.test(bucket)) {
    throw new Error(`Storage Profile "${profile.key}" names no bucket this command can serve by Host; state it with --private-host <bucket>.`);
  }
  const defaults = defaultPhisCdnPrivateFiles(format, host);
  return { bucketHost: bucket, secretFile: optional(flags, "secret-file") ?? defaults.secretFile, ...(defaults.luaFile ? { luaFile: defaults.luaFile } : {}) };
}

/** The signing secret as stored, refused where it is missing or not one Core wrote. */
async function readSigningSecret(deps: PhisCdnCommandDeps, cdn: SiteCdnRecord, siteKey: string) {
  if (!cdn.signingSecretReference) throw new Error(`The CDN of ${siteKey} has no signing secret. Attach a private bucket: phis cdn attach --private-profile <key>.`);
  const secret = await deps.readSecret(cdn.signingSecretReference);
  if (!secret || !PHIS_CDN_SIGNING_SECRET_PATTERN.test(secret)) {
    throw new Error(`The signing secret of ${siteKey} (${cdn.signingSecretReference}) is missing or not one PhiS wrote. Rotate it: phis cdn rotate-secret.`);
  }
  return secret;
}

/**
 * `phis cdn nginx [--format nginx|apache|caddy]`: prints the host's file (and, for Apache with a private
 * bucket, the Lua beside it). `--secret-file <path>` writes the signing secret there in the format's syntax;
 * `--write` (nginx only, on this host) puts the file and the secret in place, checks and reloads. The secret
 * is never printed.
 */
export async function configureCdnNginx(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const format = readPhisCdnWebServerFormat(optional(flags, "format"));
  const { site, cdn, host } = await readCdnHost(deps, flags);
  const gated = await readPrivateHostInput(deps, flags, site, cdn, format, host);
  const write = flags.get("write") === true;
  if (write && format !== "nginx") throw new Error(`--write writes nginx on this host; place the ${format} files yourself (leave out --write).`);
  const rendered = renderPhisCdnWebServer(format, { host, upstream: readUpstream(flags), tls: flags.get("tls") === true, private: gated });
  let secretFile: { path: string; group: string | null } | null = null;
  if (gated && (write || optional(flags, "secret-file") !== undefined)) {
    secretFile = writePhisCdnServerFile(gated.secretFile, renderPhisCdnSecretFile(format, host, await readSigningSecret(deps, cdn, site.key)));
  }
  const base = {
    ok: true,
    action: "cdn.nginx" as const,
    format,
    site: site.key,
    host,
    private: gated ? { bucketHost: gated.bucketHost, secretFile: gated.secretFile, luaFile: gated.luaFile ?? null } : null,
    secretFile,
    companions: rendered.companions,
    content: rendered.content,
  };
  if (!write) return { ...base, written: null };
  return { ...base, written: writeNginx(host, rendered.content) };
}

/** `phis cdn tls`: the plain file, a certificate over its challenge, then the HTTPS file (nginx). */
export async function obtainCdnTls(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const { site, cdn, host } = await readCdnHost(deps, flags);
  const upstream = readUpstream(flags);
  const gated = await readPrivateHostInput(deps, flags, site, cdn, "nginx", host);
  if (gated) writePhisCdnServerFile(gated.secretFile, renderPhisCdnSecretFile("nginx", host, await readSigningSecret(deps, cdn, site.key)));
  writeNginx(host, renderPhisCdnNginxConfig({ host, upstream, tls: false, private: gated }));
  const certificate = obtainPhiCertificate({ kind: "nginx", domain: host, email: optional(flags, "email") ?? null });
  const written = writeNginx(host, renderPhisCdnNginxConfig({ host, upstream, tls: true, private: gated }));
  return { ok: true, action: "cdn.tls" as const, site: site.key, host, certificate: certificate.command, written };
}

/**
 * `phis cdn rotate-secret`: a new signing secret under a new reference, the old one removed. Addresses minted
 * before stop verifying once the web server reads the new one (`403`); a client mints again, and a minted
 * address lives an hour at most. `--secret-file <path> [--format nginx|apache]` writes the new one there;
 * `--write` (nginx, with `--secret-file`: the path the vhost includes, which Core does not keep) also checks
 * and reloads nginx on this host. Everything a flag can get wrong is refused before the secret is rotated.
 */
export async function rotateCdnSecret(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  const cdn = await readSiteCdn(deps.pool, site.id);
  if (!cdn || cdn.privateStorageProfileId === null || !cdn.signingSecretReference) {
    throw new Error(`The CDN of ${site.key} has no private bucket, so it signs nothing. Attach one: phis cdn attach --private-profile <key>.`);
  }
  // Refused before anything is rotated: a refusal after it would leave the new secret where no host reads it.
  const format = readPhisCdnWebServerFormat(optional(flags, "format"));
  if (format === "caddy") throw new Error(PHIS_CDN_CADDY_PRIVATE_REFUSAL);
  const write = flags.get("write") === true;
  if (write && format !== "nginx") throw new Error(`--write writes nginx on this host; write the ${format} secret with --secret-file.`);
  const path = optional(flags, "secret-file");
  if (write && path === undefined) {
    throw new Error("--write needs --secret-file <path>: the file the CDN's nginx includes, as phis cdn nginx printed it "
      + "(/etc/nginx/phis-cdn/<host>.secret.conf unless it was given another --secret-file).");
  }
  const host = new URL(cdn.publicBaseUrl).hostname;
  const stored = await storeSigningSecret(deps, site);
  await setSiteCdnPrivate(deps.pool, { siteId: site.id, privateStorageProfileId: cdn.privateStorageProfileId, signingSecretReference: stored.reference });
  const previousRemoved = deps.deleteSecret ? await deps.deleteSecret(cdn.signingSecretReference) : false;
  const secretFile = path === undefined ? null : writePhisCdnServerFile(path, renderPhisCdnSecretFile(format, host, stored.value));
  const reload = write ? [runPhiSystemCommand("nginx", ["-t"]), reloadPhiWebServer("nginx", "reload")] : null;
  return {
    ok: true,
    action: "cdn.rotate-secret" as const,
    site: site.key,
    host,
    reference: stored.reference,
    previousRemoved,
    secretFile,
    reloaded: reload,
    note: secretFile
      ? format === "apache"
        ? "Apache's Lua reads the secret per request: no reload needed."
        : write ? "nginx was reloaded." : "Reload nginx to read the new secret."
      : "Write the new secret where the CDN host reads it (--secret-file, or phis cdn nginx --write), then reload; until then it refuses new addresses.",
  };
}

/**
 * `phis cdn access`: what a Private file requires, replaced whole -- the one thing about it that changes.
 * The bytes and the key never do.
 */
export async function setCdnFileAccess(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const { site, target } = await openCdn(deps, flags);
  const key = required(flags, "key");
  const row = await readSiteCdnFile(deps.pool, site.id, key, { includeWithdrawn: true });
  if (!row) throw new Error(`${key} is not published on ${site.key}.`);
  if (!isPhisCdnFilePrivate(row)) throw new Error(`${key} is a public file; only what a Private file requires can change.`);
  const requires = readRequires(flags);
  if (requires === undefined) throw new Error("Missing --requires <product>[,<product>].");
  const access = await resolvePhisCdnAccess(deps.pool, target, { gated: true, requires });
  if (!await replaceSiteCdnFileRequirements(deps.pool, { siteId: site.id, key, requiredProductIds: access.productIds })) {
    throw new PhisCdnPublishRefusal("not-configured", `${key} is no Private file of ${site.key}.`);
  }
  const after = (await readSiteCdnFile(deps.pool, site.id, key, { includeWithdrawn: true }))!;
  return { ok: true, action: "cdn.access" as const, site: site.key, key, before: row.requires ?? [], requires: after.requires ?? [] };
}

/** `phis cdn grants`: the addresses Core minted, newest first -- subject, Add-on, nonce, never an address. */
export async function listCdnGrants(deps: PhisCdnCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  if (!await readSiteCdn(deps.pool, site.id)) throw new Error(`Site ${site.key} has no CDN.`);
  const sinceText = optional(flags, "since");
  const since = sinceText === undefined ? null : new Date(sinceText);
  if (since && Number.isNaN(since.getTime())) throw new Error(`--since "${sinceText}" is not an ISO instant.`);
  const limitText = optional(flags, "limit") ?? "100";
  if (!/^[0-9]{1,4}$/u.test(limitText) || Number(limitText) < 1 || Number(limitText) > 1000) throw new Error("--limit is 1 to 1000.");
  const grants = await listSiteCdnGrants(deps.pool, { siteId: site.id, key: optional(flags, "key") ?? null, since, limit: Number(limitText) });
  return { ok: true, action: "cdn.grants" as const, site: site.key, grants };
}

/**
 * `phis cdn import-hosts list|add|remove --site <key> [<host>]`: the hosts an Add-on's `cdn-publish:v1` may
 * import from or link to for this Site. Written only here, on the Core host; each host is a lowercase name,
 * without scheme, port, path or wildcard, matched exactly.
 */
export async function runCdnImportHosts(deps: PhisCdnCommandDeps, args: readonly string[], flags: FlagMap) {
  const [verb, ...rest] = args;
  if (verb !== "list" && verb !== "add" && verb !== "remove") {
    throw new Error("Unknown import-hosts command. Use: phis cdn import-hosts list|add|remove --site <site key> [<host>]");
  }
  const site = await requireSite(deps.pool, flags);
  const cdn = await readSiteCdn(deps.pool, site.id);
  if (!cdn) throw new Error(`Site ${site.key} has no CDN. Attach one first: phis cdn attach --site ${site.key} --profile <key> --public-base-url <url>.`);
  if (verb === "list") {
    if (rest.length > 0) throw new Error("phis cdn import-hosts list takes no host.");
    return { ok: true, action: "cdn.import-hosts.list" as const, site: site.key, hosts: [...cdn.importHosts].sort() };
  }
  if (rest.length !== 1) throw new Error(`phis cdn import-hosts ${verb} takes one host name.`);
  const host = readPhisCdnImportHost(rest[0]!);
  if (!host) throw new Error(`"${rest[0]}" is not a host name: use lowercase labels (github.com), without scheme, port, path or wildcard.`);
  const after = await changeSiteCdnImportHost(deps.pool, site.id, host, verb);
  const changed = after !== null;
  // Unchanged: the list read above already says it (host there for add, absent for remove).
  const hosts = after ?? cdn.importHosts;
  return {
    ok: true,
    action: verb === "add" ? "cdn.import-hosts.add" as const : "cdn.import-hosts.remove" as const,
    site: site.key,
    host,
    changed,
    hosts: [...hosts].sort(),
  };
}

export async function runPhisCdnCommand(deps: PhisCdnCommandDeps, command: string | undefined, flags: FlagMap, args: readonly string[] = []) {
  switch (command) {
    case "attach": return attachCdn(deps, flags);
    case "detach": return detachCdn(deps, flags);
    case "publish": return publishCdnFile(deps, flags);
    case "list": return listCdnFiles(deps, flags);
    case "withdraw": return withdrawCdnFile(deps, flags);
    case "check": return checkCdn(deps, flags);
    case "nginx": return configureCdnNginx(deps, flags);
    case "tls": return obtainCdnTls(deps, flags);
    case "rotate-secret": return rotateCdnSecret(deps, flags);
    case "access": return setCdnFileAccess(deps, flags);
    case "grants": return listCdnGrants(deps, flags);
    case "import-hosts": return runCdnImportHosts(deps, args, flags);
    default:
      throw new Error("Unknown cdn command. Use: attach, detach, publish, list, withdraw, check, access, grants, import-hosts, nginx, tls, rotate-secret");
  }
}
