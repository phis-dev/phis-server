import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Pool } from "pg";

import {
  PhisCdnFileFlag,
  PhisCdnMintFlag,
  PhisCdnQueryFlag,
  isPhisCdnError,
  phisCdnSignedPayload,
  type PhisCdnMintRequestV1,
} from "@phis/contracts/addon";
import { PhisProductFlag, type PhisProductId } from "@phis/contracts/products";

import { PhiTestCdnStorage } from "../../test/pg/cdn-fake-storage";
import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { deletePhiCliSiteByKey } from "../db/cli-sites.mts";
import { ensureEntitlementSubject, findEntitlementSubject, grantEntitlement } from "../db/entitlements.mts";
import { registerProduct, setProductState } from "../db/products.mts";
import { readSiteCdn } from "../db/site-cdn.mts";
import { buildPhisAddonCdnCapability } from "../lib/addons/cdn-capability";
import { buildPhisAddonCdnDeliverCapability } from "../lib/addons/cdn-deliver-capability";
import { normalizePhisProductDraft } from "../lib/addons/product-draft.ts";
import { mintPhisCdnAddress, type PhisCdnMintCaller } from "../lib/cdn-deliver.mts";
import { linkPhisCdnFile, putPhisCdnFile } from "../lib/cdn-publish.mts";
import { PhiMediaStorageProfileFlags } from "../lib/constants/media";
import { openPhisCdnTargetForCli, runPhisCdnCommand, type PhisCdnCommandDeps } from "./cdn.mts";

/*
 * Private files end to end against the database: `phis cdn attach --private-profile` and its secret, a
 * Private publish into the second bucket with what it requires, `cdn:v1` hiding it unless asked with
 * IncludePrivate, `cdn-deliver:v1` minting for the entitled and refusing everyone else, the grants it
 * writes, and `phis cdn access`, `grants`, `withdraw --delete`, `check` on both buckets.
 */

const configured = process.env.PHIS_PG_TEST === "1";
const flags = (entries: Record<string, string | true>) => new Map<string, string | boolean>(Object.entries(entries));
const SUPPLIER = "@pgtest/releases";
const BETA = `${SUPPLIER}:app.testing` as PhisProductId;
const LICENCE = `${SUPPLIER}:app.licence` as PhisProductId;
const ADDON = "@pgtest/releases";

describe.skipIf(!configured)("private CDN files", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let root: string;
  let files: string;
  const publicStorage = new PhiTestCdnStorage();
  const privateStorage = new PhiTestCdnStorage();
  const secrets = new Map<string, string>();
  let deps: PhisCdnCommandDeps;
  const cdn = (command: string, entries: Record<string, string | true> = {}) =>
    runPhisCdnCommand(deps, command, flags({ site: site.key, ...entries }));

  let tester: number;
  let stranger: number;

  async function profile(key: string) {
    await pool.query(
      `INSERT INTO phis.media_storage_profiles (site_id, key, provider_id, config, flags, checksum_algorithm)
       VALUES ($1, $2, '@pgtest/storage/s3', $3::jsonb, $4, 'sha256')`,
      [site.id, key, JSON.stringify({ bucket: `${key}.cdn.example.invalid` }), PhiMediaStorageProfileFlags.Cdn],
    );
  }

  async function product(id: PhisProductId) {
    const key = id.slice(id.lastIndexOf(":") + 1);
    await registerProduct(pool, {
      siteId: site.id, supplier: SUPPLIER, listeners: [],
      draft: normalizePhisProductDraft({ key, type: "access", title: key, summary: "", flags: PhisProductFlag.Free }),
    });
    await setProductState(pool, { siteId: site.id, supplier: SUPPLIER, key, state: "active", listeners: [], providers: () => [] });
  }

  async function entitle(userId: number, id: PhisProductId) {
    const subject = await ensureEntitlementSubject(pool, site.id, userId);
    const subjectId = (await findEntitlementSubject(pool, site.id, subject))!.id;
    await grantEntitlement(pool, {
      siteId: site.id, subjectId, product: id, source: SUPPLIER, reference: `t-${randomUUID()}`,
      startsAt: null, endsAt: null, quantity: null, counted: false, listeners: [], replaces: null,
    });
    return subject;
  }

  function file(name: string, bytes: Buffer) {
    const directory = path.join(files, randomUUID());
    mkdirSync(directory);
    const target = path.join(directory, name);
    writeFileSync(target, bytes);
    return target;
  }

  const minter = (rest: Partial<PhisCdnMintCaller> = {}): PhisCdnMintCaller => ({
    siteId: site.id,
    addonId: ADDON,
    actorUserId: tester,
    onBehalf: false,
    readSecret: async (reference) => secrets.get(reference) ?? null,
    ...rest,
  });
  const mint = (request: PhisCdnMintRequestV1, rest: Partial<PhisCdnMintCaller> = {}) => mintPhisCdnAddress(pool, minter(rest), request);
  const thrown = async (work: Promise<unknown>) => {
    const error = await work.then(() => null, (caught: unknown) => caught);
    return isPhisCdnError(error) ? error.code : error;
  };

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    await publicStorage.start();
    await privateStorage.start();
    root = mkdtempSync(path.join(os.tmpdir(), "phis-cdn-private-root-"));
    files = mkdtempSync(path.join(os.tmpdir(), "phis-cdn-private-files-"));
    deps = {
      root,
      pool,
      readSecret: async (reference) => secrets.get(reference) ?? null,
      writeSecret: async ({ reference, value }) => { secrets.set(reference, value); },
      deleteSecret: async (reference) => secrets.delete(reference),
      adapterFor: async (bucket) => (bucket.key === "private" ? privateStorage : publicStorage).adapter(),
      progress: () => {},
    };
  });

  beforeEach(async () => {
    site = await createPhiTestSite("cdnpriv");
    await profile("cdn");
    await profile("private");
    await product(BETA);
    await product(LICENCE);
    tester = await createPhiTestUser(site);
    stranger = await createPhiTestUser(site);
    await entitle(tester, BETA);
    publicStorage.reset();
    privateStorage.reset();
    secrets.clear();
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await publicStorage.stop();
    await privateStorage.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(files, { recursive: true, force: true });
    await closePhiTestPool();
  });

  async function attach() {
    return cdn("attach", { profile: "cdn", "public-base-url": "https://cdn.example.invalid", "private-profile": "private" });
  }

  async function publishBeta(name = "App_1.dmg", bytes = Buffer.from("beta build\n")) {
    return cdn("publish", { name: "app-beta", version: "1:2.0+beta", file: file(name, bytes), private: true, requires: `${BETA},${LICENCE}` });
  }

  it("attaches a private bucket with a signing secret of its own, and refuses what would not be private", async () => {
    await expect(cdn("attach", { profile: "cdn", "public-base-url": "https://cdn.example.invalid", "private-profile": "cdn" }))
      .rejects.toThrow(/another bucket/u);
    await expect(cdn("attach", { profile: "cdn", "public-base-url": "https://host.example.invalid/cdn", "private-profile": "private" }))
      .rejects.toThrow(/host's root/u);
    const attached = await attach();
    expect(attached).toMatchObject({ action: "cdn.attach", privateProfile: "private", signsAddresses: true, secretCreated: true });
    const row = (await readSiteCdn(pool, site.id))!;
    expect(row.signingSecretReference).toMatch(new RegExp(`^site:${site.key}:core:cdn\\.signing\\.[0-9a-f]{12}$`, "u"));
    expect(secrets.get(row.signingSecretReference!)).toMatch(/^[0-9a-f]{64}$/u);
    // Attaching again keeps the secret.
    expect(await attach()).toMatchObject({ secretCreated: false });
    expect((await readSiteCdn(pool, site.id))!.signingSecretReference).toBe(row.signingSecretReference);
  });

  it("publishes a Private file into the private bucket, with what it requires, and hides it from public reads", async () => {
    await cdn("attach", { profile: "cdn", "public-base-url": "https://cdn.example.invalid" });
    await expect(publishBeta()).rejects.toMatchObject({ code: "private-not-configured" });
    await attach();
    await expect(cdn("publish", { name: "app-beta", version: "1", file: file("a.dmg", Buffer.from("x")), private: true }))
      .rejects.toThrow(/--requires/u);
    await expect(cdn("publish", { name: "app-beta", version: "1", file: file("a.dmg", Buffer.from("x")), requires: BETA }))
      .rejects.toThrow(/belongs to --private/u);
    await expect(cdn("publish", { name: "app-beta", version: "1", file: file("a.dmg", Buffer.from("x")), private: true, requires: `${SUPPLIER}:nope` }))
      .rejects.toMatchObject({ code: "requires-invalid" });
    await expect(cdn("publish", { name: "app-beta", version: "1", file: file("a.dmg", Buffer.from("x")), private: true, requires: `${BETA},${BETA}` }))
      .rejects.toMatchObject({ code: "requires-invalid" });

    const published = await publishBeta();
    const key = "app-beta/1:2.0+beta/App_1.dmg";
    expect(published).toMatchObject({ action: "cdn.publish", file: { key, url: "", flags: PhisCdnFileFlag.Private, requires: [LICENCE, BETA].sort() } });
    expect(privateStorage.objects.has(key)).toBe(true);
    expect(publicStorage.objects.has(key)).toBe(false);
    await cdn("publish", { name: "app", version: "1", file: file("readme.txt", Buffer.from("hello\n")) });

    const reader = buildPhisAddonCdnCapability({ siteId: site.id, addonId: ADDON, readsPrivate: false });
    expect(await reader.file(key)).toBeNull();
    expect((await reader.files()).map((entry) => entry.key)).toEqual(["app/1/readme.txt"]);
    expect((await reader.filesPage()).files.map((entry) => entry.key)).toEqual(["app/1/readme.txt"]);
    expect(await thrown(reader.file(key, { flags: PhisCdnQueryFlag.IncludePrivate }))).toBe("forbidden");
    expect(await thrown(reader.files({ flags: 1 << 3 }))).toBe("invalid_input");

    const privileged = buildPhisAddonCdnCapability({ siteId: site.id, addonId: ADDON, readsPrivate: true });
    expect(await privileged.file(key)).toBeNull();
    expect(await privileged.file(key, { flags: PhisCdnQueryFlag.IncludePrivate })).toMatchObject({ key, url: "", flags: PhisCdnFileFlag.Private, requires: [LICENCE, BETA].sort() });
    expect((await privileged.filesPage({ flags: PhisCdnQueryFlag.IncludePrivate })).files.map((entry) => entry.key)).toEqual(["app/1/readme.txt", key]);

    const listed = await cdn("list", { access: "private" });
    expect(listed.action === "cdn.list" && listed.files.map((entry) => [entry.key, entry.private])).toEqual([[key, true]]);
  });

  it("mints a signed address for the entitled acting user, as the CDN host recomputes it, and records the grant", async () => {
    await attach();
    await publishBeta();
    const key = "app-beta/1:2.0+beta/App_1.dmg";
    const now = new Date("2026-12-15T12:00:00.250Z");
    const result = await mint({ key }, { now: () => now });
    if (!result.ok) throw new Error(`refused: ${result.refusal}`);
    expect(result.flags).toBe(0);
    expect(result.address).toMatchObject({
      via: "cdn-host", sizeBytes: 11, fileName: "App_1.dmg", expiresAt: "2026-12-15T12:05:00.000Z",
      sha256: createHash("sha256").update("beta build\n").digest("hex"),
    });
    const url = new URL(result.address.url);
    expect(`${url.origin}${url.pathname}`).toBe("https://cdn.example.invalid/.p/app-beta/1%3A2.0%2Bbeta/App_1.dmg");
    const e = Number(url.searchParams.get("e"));
    const n = url.searchParams.get("n")!;
    expect(e).toBe(Date.parse("2026-12-15T12:05:00Z") / 1000);
    expect(n).toMatch(/^[A-Za-z0-9_-]{16}$/u);
    // As nginx's secure_link_md5 computes it, from the decoded path and the stored secret.
    const secret = secrets.get((await readSiteCdn(pool, site.id))!.signingSecretReference!)!;
    const expected = createHash("md5").update(phisCdnSignedPayload(e, decodeURIComponent(url.pathname), n, secret)).digest("base64url");
    expect(url.searchParams.get("s")).toBe(expected);

    const { rows } = await pool.query(
      `SELECT g.subject, g.addon_id, g.nonce, g.flags, g.minted_at, g.expires_at FROM phis.site_cdn_grants g WHERE g.site_id = $1`, [site.id],
    );
    expect(rows).toEqual([{
      subject: await ensureEntitlementSubject(pool, site.id, tester), addon_id: ADDON, nonce: n, flags: 0,
      minted_at: new Date("2026-12-15T12:00:00Z"), expires_at: new Date("2026-12-15T12:05:00Z"),
    }]);

    // A resume is minted and logged, never counted.
    const resumed = await mint({ key, flags: PhisCdnMintFlag.Resume, ttlSeconds: 3600 });
    expect(resumed.ok && resumed.flags).toBe(PhisCdnMintFlag.Resume);
    const counts = await buildPhisAddonCdnCapability({ siteId: site.id, addonId: ADDON, readsPrivate: true })
      .grantCounts({ since: "2026-01-01T00:00:00Z", until: "2030-01-01T00:00:00Z" });
    expect(counts).toEqual([{ key, grants: 1, subjects: 1 }]);

    const grants = await cdn("grants", { key });
    expect(grants.action === "cdn.grants" && grants.grants.map((grant) => grant.flags)).toEqual([1, 0]);
  });

  it("holds the TTL to 60..3600 seconds and the request to the contract's shape", async () => {
    await attach();
    await publishBeta();
    const key = "app-beta/1:2.0+beta/App_1.dmg";
    expect(await thrown(mint({ key, ttlSeconds: 59 }))).toBe("invalid_input");
    expect(await thrown(mint({ key, ttlSeconds: 3601 }))).toBe("invalid_input");
    expect(await thrown(mint({ key, ttlSeconds: 1.5 }))).toBe("invalid_input");
    expect(await thrown(mint({ key, flags: 2 }))).toBe("invalid_input");
    expect(await thrown(mint({ key: "not a key" }))).toBe("invalid_input");
    expect(await thrown(mint({ key, fileName: "other.dmg" }))).toBe("invalid_input");
    const shortest = await mint({ key, ttlSeconds: 60 });
    const longest = await mint({ key, ttlSeconds: 3600 });
    expect(shortest.ok && longest.ok).toBe(true);
    if (shortest.ok && longest.ok) {
      expect(Date.parse(longest.address.expiresAt) - Date.parse(shortest.address.expiresAt)).toBeGreaterThanOrEqual(3540_000);
    }
  });

  it("refuses: not entitled, no subject, another subject without onBehalf, a public, unknown or withdrawn file, no private side", async () => {
    await attach();
    await publishBeta();
    await cdn("publish", { name: "app", version: "1", file: file("readme.txt", Buffer.from("hello\n")) });
    const key = "app-beta/1:2.0+beta/App_1.dmg";

    expect(await mint({ key }, { actorUserId: stranger })).toEqual({
      ok: false, refusal: "not-entitled", message: expect.any(String) as string, requires: [LICENCE, BETA].sort(),
    });
    expect(await mint({ key }, { actorUserId: null })).toMatchObject({ ok: false, refusal: "subject-required" });

    const testerSubject = await ensureEntitlementSubject(pool, site.id, tester);
    expect(await mint({ key, subject: testerSubject }, { actorUserId: stranger })).toMatchObject({ ok: false, refusal: "on-behalf-refused" });
    expect(await mint({ key, subject: testerSubject }, { actorUserId: null })).toMatchObject({ ok: false, refusal: "on-behalf-refused" });
    // The acting user naming their own subject needs no declaration; a licence route with onBehalf may name any.
    expect(await mint({ key, subject: testerSubject })).toMatchObject({ ok: true });
    expect(await mint({ key, subject: testerSubject }, { actorUserId: null, onBehalf: true })).toMatchObject({ ok: true });
    const strangerSubject = await ensureEntitlementSubject(pool, site.id, stranger);
    expect(await mint({ key, subject: strangerSubject }, { actorUserId: null, onBehalf: true })).toMatchObject({ ok: false, refusal: "not-entitled" });
    // Holding the other product is enough: requires is any-of.
    await entitle(stranger, LICENCE);
    expect(await mint({ key }, { actorUserId: stranger })).toMatchObject({ ok: true });

    expect(await mint({ key: "app/1/readme.txt" })).toMatchObject({ ok: false, refusal: "not-private" });
    expect(await mint({ key: "app/9/none.bin" })).toMatchObject({ ok: false, refusal: "not-found" });
    await cdn("withdraw", { key });
    expect(await mint({ key })).toMatchObject({ ok: false, refusal: "not-found" });
    await pool.query(`UPDATE phis.site_cdns SET private_storage_profile_id = NULL, signing_secret_reference = NULL WHERE site_id = $1`, [site.id]);
    expect(await mint({ key: "app/1/readme.txt" })).toMatchObject({ ok: false, refusal: "not-configured" });
  });

  it("refuses an unverified hook with forbidden", async () => {
    const deliver = buildPhisAddonCdnDeliverCapability({
      addonId: ADDON, siteId: site.id, siteKey: site.key, actorUserId: null, onBehalf: true, unauthenticated: true,
    });
    expect(await thrown(deliver.mint({ key: "app/1/x.bin" }))).toBe("forbidden");
  });

  it("changes only what a Private file requires, deletes its bytes from the private bucket, and checks both buckets", async () => {
    await attach();
    await publishBeta();
    const key = "app-beta/1:2.0+beta/App_1.dmg";
    expect(await cdn("access", { key, requires: LICENCE })).toMatchObject({ before: [LICENCE, BETA].sort(), requires: [LICENCE] });
    expect(await mint({ key })).toMatchObject({ ok: false, refusal: "not-entitled", requires: [LICENCE] });
    await cdn("publish", { name: "app", version: "1", file: file("readme.txt", Buffer.from("hello\n")) });
    await expect(cdn("access", { key: "app/1/readme.txt", requires: LICENCE })).rejects.toThrow(/public file/u);

    expect(await cdn("check")).toMatchObject({ ok: true, objects: 2, recorded: 2 });
    // Bytes in the wrong bucket are named, not adopted.
    privateStorage.objects.set("app/1/readme.txt", { body: Buffer.from("hello\n"), contentType: "text/plain" });
    const drift = await cdn("check");
    expect(drift.action === "cdn.check" && drift.unrecorded).toEqual([
      { key: "app/1/readme.txt", sizeBytes: 6, flags: 0, reason: expect.stringMatching(/public bucket/u) as string },
    ]);
    privateStorage.objects.delete("app/1/readme.txt");

    await cdn("withdraw", { key, delete: true });
    expect(privateStorage.objects.has(key)).toBe(false);
    expect(await cdn("check")).toMatchObject({ ok: true, objects: 1 });
  });

  it("takes a Private put from an Add-on into the private bucket and refuses a Private link", async () => {
    await attach();
    const target = (await openPhisCdnTargetForCli(deps, site.id))!;
    const put = await putPhisCdnFile(pool, target, {
      name: "models", version: "7", fileName: "model.json", body: "{\"a\":1}", flags: PhisCdnFileFlag.Private, requires: [BETA],
    }, { addonId: ADDON, maxObjectBytes: 1_000_000 });
    expect(put).toMatchObject({ ok: true, file: { key: "models/7/model.json", url: "", flags: PhisCdnFileFlag.Private, requires: [BETA] } });
    expect(privateStorage.objects.has("models/7/model.json")).toBe(true);
    expect(await putPhisCdnFile(pool, target, { name: "models", version: "8", fileName: "model.json", body: "{}", requires: [BETA] }, {
      addonId: ADDON, maxObjectBytes: 1_000_000,
    })).toMatchObject({ ok: false, refusal: "requires-invalid" });
    await expect(putPhisCdnFile(pool, target, { name: "models", version: "9", fileName: "model.json", body: "{}", flags: 2 }, {
      addonId: ADDON, maxObjectBytes: 1_000_000,
    })).rejects.toThrow(/PhisCdnFileFlag/u);
    expect(await linkPhisCdnFile(pool, target, {
      name: "models", version: "10", fileName: "model.bin", url: "https://files.example.com/m.bin", sizeBytes: 3,
      sha256: "a".repeat(64), flags: PhisCdnFileFlag.Private, requires: [BETA],
    }, { addonId: ADDON, importHosts: ["files.example.com"], maxObjectBytes: 1_000_000 })).toMatchObject({ ok: false, refusal: "link-not-private" });
  });

  it("removes a Site that holds Private files, products and all", async () => {
    await attach();
    await publishBeta();
    expect(await deletePhiCliSiteByKey(pool, site.key)).toMatchObject({ key: site.key });
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM phis.products WHERE site_id = $1`, [site.id]);
    expect(rows[0]).toEqual({ n: 0 });
  });

  it("rotates the signing secret under a new reference, so the next mint signs with the new one", async () => {
    await attach();
    await publishBeta();
    const before = (await readSiteCdn(pool, site.id))!.signingSecretReference!;
    const rotated = await cdn("rotate-secret");
    expect(rotated).toMatchObject({ action: "cdn.rotate-secret", previousRemoved: true, secretFile: null });
    const after = (await readSiteCdn(pool, site.id))!.signingSecretReference!;
    expect(after).not.toBe(before);
    expect(secrets.has(before)).toBe(false);
    const result = await mint({ key: "app-beta/1:2.0+beta/App_1.dmg" });
    if (!result.ok) throw new Error(result.refusal);
    const url = new URL(result.address.url);
    const e = Number(url.searchParams.get("e"));
    expect(url.searchParams.get("s")).toBe(createHash("md5")
      .update(phisCdnSignedPayload(e, decodeURIComponent(url.pathname), url.searchParams.get("n")!, secrets.get(after)!)).digest("base64url"));
  });

  it("refuses a rotation the CDN host could not take before it rotates anything", async () => {
    await attach();
    const before = (await readSiteCdn(pool, site.id))!.signingSecretReference!;
    // Caddy cannot serve a private bucket, so no secret file of its kind exists (N2).
    await expect(cdn("rotate-secret", { format: "caddy", "secret-file": path.join(root, "never.conf") })).rejects.toThrow(/Caddy cannot check/u);
    // --write writes where the vhost includes, which Core does not keep: stated, never guessed (N3).
    await expect(cdn("rotate-secret", { write: true })).rejects.toThrow(/--write needs --secret-file/u);
    await expect(cdn("rotate-secret", { format: "apache", write: true, "secret-file": path.join(root, "never.secret") }))
      .rejects.toThrow(/--write writes nginx/u);
    expect((await readSiteCdn(pool, site.id))!.signingSecretReference).toBe(before);
    expect(secrets.has(before)).toBe(true);
  });
});
