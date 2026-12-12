import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  deletePhisSecretWithDb,
  listPhisSecretsWithDb,
  readPhisSecretWithDb,
  writePhisSecretWithDb,
} from "./server-secrets-store.mts";
import { encryptPhiSecret } from "@/lib/secrets/crypto";
import { buildPhiSecretReference } from "@/lib/secrets/reference";
import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";

const key = { keyHex: "c".repeat(64), version: 2 };
const keyring = { current: key, previous: [] };
const otherKeyring = { current: { keyHex: "d".repeat(64), version: 2 }, previous: [] };

describe("server secret store", () => {
  let site: PhiTestSite;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("secrets");
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.server_secrets WHERE reference LIKE 'core:pgtest-%'`);
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("round-trips a Site-scoped secret through the database", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "smtp-password",
    });

    await writePhisSecretWithDb(pool, { reference, value: "hunter2", key, siteId: site.id });

    expect(await readPhisSecretWithDb(pool, reference, keyring)).toBe("hunter2");
    expect(await readPhisSecretWithDb(pool, reference, keyring)).not.toBeNull();
  });

  it("never stores the value in a readable column", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "readable-check",
    });
    await writePhisSecretWithDb(pool, {
      reference,
      value: "plaintext-canary",
      key,
      siteId: site.id,
    });

    const { rows } = await pool.query<{ row: string }>(
      `SELECT s::text AS row FROM phis.server_secrets s WHERE s.reference = $1`,
      [reference],
    );
    expect(rows[0]!.row).not.toContain("plaintext-canary");
  });

  it("replaces a rotated secret in place", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "rotating",
    });
    await writePhisSecretWithDb(pool, { reference, value: "first", key, siteId: site.id });
    const before = await listPhisSecretsWithDb(pool, { siteId: site.id });
    await writePhisSecretWithDb(pool, { reference, value: "second", key, siteId: site.id });

    expect(await readPhisSecretWithDb(pool, reference, keyring)).toBe("second");
    expect((await listPhisSecretsWithDb(pool, { siteId: site.id })).length).toBe(before.length);
  });

  it("refuses to read a secret with the wrong key rather than answering null", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "wrong-key",
    });
    await writePhisSecretWithDb(pool, { reference, value: "x", key, siteId: site.id });

    await expect(readPhisSecretWithDb(pool, reference, otherKeyring)).rejects.toThrow();
  });

  it("answers null for a secret nobody configured", async () => {
    const pool = await requirePhiTestDatabase();
    expect(await readPhisSecretWithDb(pool, "core:pgtest-never-written", keyring)).toBeNull();
    expect(await readPhisSecretWithDb(pool, "core:pgtest-never-written", keyring)).toBeNull();
  });

  it("derives the owner columns from the reference", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "owner-columns",
    });
    await writePhisSecretWithDb(pool, { reference, value: "x", key, siteId: site.id });

    const stored = (await listPhisSecretsWithDb(pool, { siteId: site.id }))
      .find((entry) => entry.reference === reference)!;
    expect(stored.addonId).toBeNull();
    expect(stored.siteId).toBe(site.id);
    expect(stored.keyVersion).toBe(2);
  });

  it("refuses a Site-scoped reference without a Site, and the reverse", async () => {
    const pool = await requirePhiTestDatabase();
    const siteScoped = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "mismatch",
    });
    await expect(writePhisSecretWithDb(pool, { reference: siteScoped, value: "x", key }))
      .rejects.toThrow(/names a Site/u);
    await expect(writePhisSecretWithDb(pool, {
      reference: "core:pgtest-deployment-wide",
      value: "x",
      key,
      siteId: site.id,
    })).rejects.toThrow(/names no Site/u);
  });

  it("refuses an empty value", async () => {
    const pool = await requirePhiTestDatabase();
    await expect(writePhisSecretWithDb(pool, {
      reference: "core:pgtest-empty",
      value: "",
      key,
    })).rejects.toThrow(/empty secret/u);
  });

  it("takes a Site's secrets with the Site", async () => {
    const pool = await requirePhiTestDatabase();
    const doomed = await createPhiTestSite("secrets-doomed");
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: doomed.key,
      name: "goes-away",
    });
    await writePhisSecretWithDb(pool, { reference, value: "x", key, siteId: doomed.id });
    expect(await readPhisSecretWithDb(pool, reference, keyring)).not.toBeNull();

    await pool.query(`DELETE FROM phis.sites WHERE id = $1`, [doomed.id]);

    expect(await readPhisSecretWithDb(pool, reference, keyring)).toBeNull();
  });

  it("deletes on request and reports whether anything went", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "removable",
    });
    await writePhisSecretWithDb(pool, { reference, value: "x", key, siteId: site.id });

    expect(await deletePhisSecretWithDb(pool, reference)).toBe(true);
    expect(await deletePhisSecretWithDb(pool, reference)).toBe(false);
  });

  it("stores the 12-byte IV and 16-byte tag as bytes", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "sizes",
    });
    await writePhisSecretWithDb(pool, { reference, value: "sized", key, siteId: site.id });
    const { rows } = await pool.query<{ iv: number; tag: number; ct: number }>(
      `SELECT octet_length(iv) AS iv, octet_length(auth_tag) AS tag, octet_length(ciphertext) AS ct
       FROM phis.server_secrets WHERE reference = $1`,
      [reference],
    );
    expect(rows[0]).toEqual({ iv: 12, tag: 16, ct: Buffer.byteLength("sized") });
  });

  it("refuses a ciphertext moved to another row: each is bound to its reference", async () => {
    const pool = await requirePhiTestDatabase();
    const from = buildPhiSecretReference({ owner: { kind: "core" }, siteKey: site.key, name: "moved-from" });
    const to = buildPhiSecretReference({ owner: { kind: "core" }, siteKey: site.key, name: "moved-to" });
    await writePhisSecretWithDb(pool, { reference: from, value: "the-real-one", key, siteId: site.id });
    await writePhisSecretWithDb(pool, { reference: to, value: "another", key, siteId: site.id });
    await pool.query(
      `UPDATE phis.server_secrets t SET ciphertext = f.ciphertext, iv = f.iv, auth_tag = f.auth_tag
         FROM phis.server_secrets f WHERE f.reference = $1 AND t.reference = $2`,
      [from, to],
    );
    expect(await readPhisSecretWithDb(pool, from, keyring)).toBe("the-real-one");
    await expect(readPhisSecretWithDb(pool, to, keyring)).rejects.toThrow();
  });

  it("reads a secret that was stored as hex text before the conversion", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({
      owner: { kind: "core" },
      siteKey: site.key,
      name: "legacy",
    });
    const record = encryptPhiSecret("legacy-value", key, reference);
    await pool.query(
      `INSERT INTO phis.server_secrets (reference, site_id, key_version, ciphertext, iv, auth_tag)
       VALUES ($1, $2, $3, decode($4, 'hex'), decode($5, 'hex'), decode($6, 'hex'))`,
      [
        reference, site.id, record.keyVersion,
        record.ciphertext.toString("hex"), record.iv.toString("hex"), record.authTag.toString("hex"),
      ],
    );
    expect(await readPhisSecretWithDb(pool, reference, keyring)).toBe("legacy-value");
  });
});
