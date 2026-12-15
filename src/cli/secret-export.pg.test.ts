import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { writePhisSecretWithDb } from "../db/server-secrets-store.mts";
import { createPhiSecretEncryptionKey, readPhiSecretKeyring, type PhiSecretKeyring } from "../lib/secrets/crypto.ts";
import { buildPhiSecretReference } from "../lib/secrets/reference.ts";
import { getPool } from "@/lib/db";
import { exportPhisSecret, type PhisSecretExportIo } from "./secrets.mts";

describe("phis secret export against PostgreSQL", () => {
  let site: PhiTestSite;
  let keyring: PhiSecretKeyring;
  let reference: string;
  let dir: string;
  const value = "pgtest-value-ä\nsecond line";
  const journal: string[] = [];
  const io = (root: boolean): PhisSecretExportIo => ({
    isRoot: () => root,
    journal: (line) => journal.push(line),
    invokedBy: () => "pgtest-operator",
  });

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("secret-export");
    keyring = readPhiSecretKeyring({ encryptionKey: createPhiSecretEncryptionKey(), encryptionKeyVersion: 2 })!;
    reference = buildPhiSecretReference({ owner: { kind: "core" }, siteKey: site.key, name: "signing" });
    await writePhisSecretWithDb(getPool(), { reference, value, key: keyring.current, siteId: site.id });
    dir = mkdtempSync(path.join(tmpdir(), "phis-secret-export-"));
  });

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("writes the value exactly into a new 0600 file and journals the reason, never the value", async () => {
    const out = path.join(dir, "signing.secret");
    const result = await exportPhisSecret({ pool: getPool(), reference, keyring, out, reason: "move to host b", io: io(true) });
    expect(result).toMatchObject({ ok: true, reference, file: out, reason: "move to host b", by: "pgtest-operator" });
    expect(readFileSync(out, "utf8")).toBe(value);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(journal).toHaveLength(1);
    expect(journal[0]).toContain(reference);
    expect(journal[0]).toContain("move to host b");
    expect(journal[0]).not.toContain("pgtest-value");
  });

  it("refuses without root, without a reason, over an existing file, and when the journal refuses", async () => {
    const out = path.join(dir, "again.secret");
    await expect(exportPhisSecret({ pool: getPool(), reference, keyring, out, reason: "x y z", io: io(false) })).rejects.toThrow(/root only/);
    await expect(exportPhisSecret({ pool: getPool(), reference, keyring, out, reason: " ", io: io(true) })).rejects.toThrow(/--reason/);
    writeFileSync(out, "held");
    await expect(exportPhisSecret({ pool: getPool(), reference, keyring, out, reason: "again", io: io(true) })).rejects.toThrow(/EEXIST/);
    expect(readFileSync(out, "utf8")).toBe("held");
    const refused = path.join(dir, "refused.secret");
    await expect(exportPhisSecret({
      pool: getPool(), reference, keyring, out: refused, reason: "journal down",
      io: { ...io(true), journal: () => { throw new Error("journal down"); } },
    })).rejects.toThrow(/journal down/);
    expect(() => statSync(refused)).toThrow(/ENOENT/);
  });
});
