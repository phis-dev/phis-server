import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  addPhisSiteCredentialHashWithDb,
  findPhisSiteCredentialWithDb,
  generatePhisSiteCredentialSecret,
  hashPhisSiteCredentialSecret,
  issuePhisSiteCredentialWithDb,
  listPhisSiteCredentialsWithDb,
  notePhisSiteCredentialUseWithDb,
  parsePhisSiteCredentialSha256,
  PhisSiteCredentialFlag,
  revokePhisSiteCredentialsWithDb,
  writePhisSiteCredentialFile,
} from "./site-credentials.mts";
import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";

/** A Site's transport keys as PostgreSQL holds them: a key for its own Site, revocation, overlapping rotation. */
describe("Site transport keys", () => {
  let alpha: PhiTestSite;
  let beta: PhiTestSite;
  const directory = mkdtempSync(path.join(os.tmpdir(), "phis-site-credential-"));

  beforeAll(async () => {
    await requirePhiTestDatabase();
    alpha = await createPhiTestSite("credential-alpha");
    beta = await createPhiTestSite("credential-beta");
  });

  afterAll(async () => {
    rmSync(directory, { recursive: true, force: true });
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const find = async (siteKey: string | null, secret: string) =>
    findPhisSiteCredentialWithDb(await requirePhiTestDatabase(), { siteKey, secretHash: hashPhisSiteCredentialSecret(secret) });

  it("keeps only the digest, and finds the key for its own Site alone", async () => {
    const pool = await requirePhiTestDatabase();
    const { credential, secret } = await issuePhisSiteCredentialWithDb(pool, { siteId: alpha.id, label: "first" });
    expect(credential).toMatchObject({ siteKey: alpha.key, label: "first", flags: 0, state: "active", lastUsedAt: null });

    const { rows } = await pool.query<{ secret_hash: Buffer }>(`SELECT secret_hash FROM phis.site_credentials WHERE id = $1`, [credential.id]);
    expect(rows[0]!.secret_hash.equals(hashPhisSiteCredentialSecret(secret))).toBe(true);
    expect(JSON.stringify(await listPhisSiteCredentialsWithDb(pool, alpha.id))).not.toContain(secret);

    await expect(find(alpha.key, secret)).resolves.toEqual({ id: credential.id, siteId: alpha.id });
    await expect(find(beta.key, secret)).resolves.toBeNull();
    await expect(find(alpha.key, `${secret}x`)).resolves.toBeNull();
    // Naming no Site, the key is found as its own Site's (a Site's global translations), and nothing else is.
    await expect(find(null, secret)).resolves.toEqual({ id: credential.id, siteId: alpha.id });
    await expect(find(null, `${secret}x`)).resolves.toBeNull();
  });

  it("refuses a revoked key and never revokes it twice", async () => {
    const pool = await requirePhiTestDatabase();
    const { credential, secret } = await issuePhisSiteCredentialWithDb(pool, { siteId: alpha.id });
    // Another Site cannot revoke it.
    await expect(revokePhisSiteCredentialsWithDb(pool, { siteId: beta.id, id: credential.id })).resolves.toEqual([]);
    const revoked = await revokePhisSiteCredentialsWithDb(pool, { siteId: alpha.id, id: credential.id });
    expect(revoked).toEqual([expect.objectContaining({ id: credential.id, flags: PhisSiteCredentialFlag.Revoked, state: "revoked" })]);
    await expect(find(alpha.key, secret)).resolves.toBeNull();
    await expect(find(null, secret)).resolves.toBeNull();
    await expect(revokePhisSiteCredentialsWithDb(pool, { siteId: alpha.id, id: credential.id })).resolves.toEqual([]);
  });

  it("keeps two keys of one Site active through a rotation, then revokes all but the new one", async () => {
    const pool = await requirePhiTestDatabase();
    const old = await issuePhisSiteCredentialWithDb(pool, { siteId: beta.id, label: "old" });
    const next = await issuePhisSiteCredentialWithDb(pool, { siteId: beta.id, label: "next" });
    await expect(find(beta.key, old.secret)).resolves.not.toBeNull();
    await expect(find(beta.key, next.secret)).resolves.not.toBeNull();

    const revoked = await revokePhisSiteCredentialsWithDb(pool, { siteId: beta.id, allBut: next.credential.id });
    expect(revoked.map((entry) => entry.id)).toEqual([old.credential.id]);
    await expect(find(beta.key, old.secret)).resolves.toBeNull();
    await expect(find(beta.key, next.secret)).resolves.not.toBeNull();
    // Site alpha's keys are untouched.
    expect((await listPhisSiteCredentialsWithDb(pool, alpha.id)).some((entry) => entry.state === "active")).toBe(true);
  });

  it("notes the use at most once an hour", async () => {
    const pool = await requirePhiTestDatabase();
    const { credential } = await issuePhisSiteCredentialWithDb(pool, { siteId: alpha.id });
    await notePhisSiteCredentialUseWithDb(pool, credential.id);
    const first = (await listPhisSiteCredentialsWithDb(pool, alpha.id)).find((entry) => entry.id === credential.id)!.lastUsedAt;
    expect(first).not.toBeNull();
    await notePhisSiteCredentialUseWithDb(pool, credential.id);
    expect((await listPhisSiteCredentialsWithDb(pool, alpha.id)).find((entry) => entry.id === credential.id)!.lastUsedAt).toBe(first);
  });

  it("registers a key made elsewhere by its SHA-256 alone, for its own Site, once", async () => {
    const pool = await requirePhiTestDatabase();
    // As the Site's host makes it: phis-site credential generate, or openssl and sha256sum.
    const secret = generatePhisSiteCredentialSecret();
    const sha256 = hashPhisSiteCredentialSecret(secret).toString("hex");
    const credential = await addPhisSiteCredentialHashWithDb(pool, { siteId: alpha.id, sha256: sha256.toUpperCase(), label: "made on the host" });
    expect(credential).toMatchObject({ siteKey: alpha.key, label: "made on the host", state: "active", lastUsedAt: null });
    await expect(find(alpha.key, secret)).resolves.toEqual({ id: credential.id, siteId: alpha.id });
    await expect(find(beta.key, secret)).resolves.toBeNull();
    // The same key twice -- for this Site or another -- is refused, and nothing is written.
    const betaKeys = (await listPhisSiteCredentialsWithDb(pool, beta.id)).length;
    await expect(addPhisSiteCredentialHashWithDb(pool, { siteId: beta.id, sha256 })).rejects.toThrow(/registered already/u);
    expect(await listPhisSiteCredentialsWithDb(pool, beta.id)).toHaveLength(betaKeys);
    await expect(addPhisSiteCredentialHashWithDb(pool, { siteId: alpha.id, sha256: "ab".repeat(31) })).rejects.toThrow(/64 hexadecimal/u);
  });

  it("reads --sha256 as exactly 64 hexadecimal digits", () => {
    expect(parsePhisSiteCredentialSha256(` ${"aB".repeat(32)}\n`).toString("hex")).toBe("ab".repeat(32));
    for (const wrong of ["", "ab".repeat(31), "zz".repeat(32), `${"ab".repeat(32)}00`, Buffer.alloc(32).toString("base64")]) {
      expect(() => parsePhisSiteCredentialSha256(wrong)).toThrow(/64 hexadecimal/u);
    }
  });

  it("writes the key into a new 0600 file only, never over an existing one", async () => {
    const file = path.join(directory, "phis-site-credential");
    writePhisSiteCredentialFile(file, "phisk_test");
    expect(readFileSync(file, "utf8")).toBe("phisk_test");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => writePhisSiteCredentialFile(file, "phisk_other")).toThrow();
    expect(readFileSync(file, "utf8")).toBe("phisk_test");
  });
});
