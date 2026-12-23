import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { readPhisSecretWithDb } from "../db/server-secrets-store.mts";
import { createPhiSecretEncryptionKey, readPhiSecretKeyring } from "../lib/secrets/crypto.ts";
import { buildPhiAuthSecretReference } from "../lib/secrets/reference.ts";
import { runPhisAuthProviderCommand } from "./auth-providers.mts";

const configured = process.env.PHIS_PG_TEST === "1";

describe.skipIf(!configured)("phis auth provider", () => {
  let pool: Pool;
  let site: PhiTestSite;
  let folder: string;
  const keyring = readPhiSecretKeyring({ encryptionKey: createPhiSecretEncryptionKey(), encryptionKeyVersion: 2 })!;

  const run = (subcommand: string, entries: Record<string, string>, stdin = "") => runPhisAuthProviderCommand({
    pool,
    site: { id: site.id, key: site.key, publicBaseUrl: "https://demo.example" },
    subcommand,
    flags: new Map(Object.entries(entries)),
    keyring: () => keyring,
    stdin: async () => stdin,
  });
  const secretOf = (key: string) => readPhisSecretWithDb(pool, buildPhiAuthSecretReference(site.key, key), keyring);

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("cli-auth-providers");
    folder = mkdtempSync(path.join(tmpdir(), "phis-auth-provider-"));
  });

  afterAll(async () => {
    rmSync(folder, { recursive: true, force: true });
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("adds a provider with its secret from standard input and offers it where asked", async () => {
    const result = await run("add", { provider: "github", "client-id": "abc", "secret-file": "-", login: "on", restrictions: "acme, other" }, "s3cret\n");
    expect(result.data.installation).toMatchObject({
      installationKey: "github", enabled: true, loginEnabled: true, secretStatus: "configured",
      restrictions: "acme other", callbackUri: "https://demo.example/api/auth/providers/github/callback",
    });
    expect(JSON.stringify(result)).not.toContain("s3cret");
    expect(await secretOf("github")).toBe("s3cret");
    await expect(run("add", { provider: "github", "client-id": "abc" })).rejects.toThrow("already in use");
  });

  it("changes what is given and keeps the rest", async () => {
    const result = await run("set", { key: "github", "client-id": "def", restrictions: "" });
    expect(result.data.installation).toMatchObject({ clientId: "def", restrictions: "", loginEnabled: true, secretStatus: "configured" });
    expect(await secretOf("github")).toBe("s3cret");
  });

  it("reads Apple's signing key from a file and refuses what is none", async () => {
    const file = path.join(folder, "key.p8");
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }));
    const entries = { provider: "apple", key: "apple-main", "client-id": "com.example.login", "team-id": "abcde12345", "key-id": "FGHIJ67890" };
    await expect(run("add", { ...entries, "secret-file": "-" }, "not a key")).rejects.toThrow(".p8");
    const result = await run("add", { ...entries, "secret-file": file });
    expect(result.data.installation).toMatchObject({ teamId: "ABCDE12345", loginEnabled: false, secretStatus: "configured" });
    expect(await secretOf("apple-main")).toContain("BEGIN PRIVATE KEY");
  });

  it("refuses what the Admin page refuses", async () => {
    await expect(run("add", { provider: "okta", "client-id": "x" })).rejects.toThrow("Unknown provider");
    await expect(run("add", { provider: "google", "client-id": "x", tenant: "common" })).rejects.toThrow("take no tenant");
    await expect(run("add", { provider: "google", "client-id": "x", "callback-origin": "https://elsewhere.example" })).rejects.toThrow("allowedCallbackOrigins");
    await expect(run("add", { provider: "google", "client-id": "x", login: "on" })).rejects.toThrow("secret");
    await expect(run("set", { key: "github", enabled: "yes" })).rejects.toThrow("on or off");
    await expect(run("set", { key: "github" })).rejects.toThrow("Nothing to set");
    await expect(run("set", { key: "nobody", "client-id": "x" })).rejects.toThrow("Unknown installation");
  });
});
