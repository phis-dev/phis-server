import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PhisAddonSecretFlag } from "@phis/contracts/addon";

import { ensurePhisAddonGeneratedSecrets, findPhisAddonMissingSecrets } from "@/lib/addons/secrets-declared";
import { buildPhiSecretReference } from "@/lib/secrets/reference";
import { readPhisSecretWithDb, writePhisSecretWithDb } from "./server-secrets-store.mts";
import {
  activatePhiTestAddonForSite,
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";

const ADDON = "@pgtest/generated-secrets";
const key = { keyHex: "c".repeat(64), version: 2 };
const keyring = { current: key, previous: [] };
const manifest = {
  addonId: ADDON,
  secrets: [
    { name: "link-key", scope: "site" as const, description: "Signs links.", flags: PhisAddonSecretFlag.Generated },
    { name: "shared-key", scope: "addon" as const, description: "Shared.", flags: PhisAddonSecretFlag.Generated | PhisAddonSecretFlag.Required },
    { name: "plain", scope: "site" as const, description: "Operator's.", flags: 0 },
  ],
};

describe("generated Add-on secrets", () => {
  let site: PhiTestSite;
  let other: PhiTestSite;

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("gen-secrets");
    other = await createPhiTestSite("gen-secrets-other");
    await activatePhiTestAddonForSite(site, ADDON);
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`DELETE FROM phis.server_secrets WHERE addon_id = $1`, [ADDON]);
    await pool.query(`DELETE FROM phis.site_server_addons WHERE addon_id = $1`, [ADDON]);
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [ADDON]);
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("creates the missing ones per Site and once for the Add-on, as 64 hex characters, and only those", async () => {
    const pool = await requirePhiTestDatabase();
    const created = await ensurePhisAddonGeneratedSecrets(pool, manifest, [site, other], () => key);
    expect(created.map((entry) => `${entry.name}:${entry.siteKey ?? "-"}`).sort())
      .toEqual([`link-key:${other.key}`, `link-key:${site.key}`, "shared-key:-"].sort());
    expect(JSON.stringify(created)).not.toMatch(/[0-9a-f]{64}/u);
    const value = await readPhisSecretWithDb(pool, buildPhiSecretReference({ owner: { kind: "addon", addonId: ADDON }, siteKey: site.key, name: "link-key" }), keyring);
    expect(value).toMatch(/^[0-9a-f]{64}$/u);
    const plain = await readPhisSecretWithDb(pool, buildPhiSecretReference({ owner: { kind: "addon", addonId: ADDON }, siteKey: site.key, name: "plain" }), keyring);
    expect(plain).toBeNull();
  });

  it("is idempotent, and never overwrites what is stored, an operator's replacement included", async () => {
    const pool = await requirePhiTestDatabase();
    const reference = buildPhiSecretReference({ owner: { kind: "addon", addonId: ADDON }, siteKey: site.key, name: "link-key" });
    const before = await readPhisSecretWithDb(pool, reference, keyring);
    expect(await ensurePhisAddonGeneratedSecrets(pool, manifest, [site, other], () => key)).toEqual([]);
    expect(await readPhisSecretWithDb(pool, reference, keyring)).toBe(before);
    await writePhisSecretWithDb(pool, { reference, value: "operator-chosen", key, siteId: site.id });
    expect(await ensurePhisAddonGeneratedSecrets(pool, manifest, [site], () => key)).toEqual([]);
    expect(await readPhisSecretWithDb(pool, reference, keyring)).toBe("operator-chosen");
  });

  it("does not ask for the key while everything is stored", async () => {
    const pool = await requirePhiTestDatabase();
    const noKey = () => { throw new Error("no encryption key"); };
    expect(await ensurePhisAddonGeneratedSecrets(pool, manifest, [site, other], noKey)).toEqual([]);
  });

  it("loses a race quietly: two concurrent runs store one value", async () => {
    const pool = await requirePhiTestDatabase();
    const racing = await createPhiTestSite("gen-secrets-race");
    const results = await Promise.all([
      ensurePhisAddonGeneratedSecrets(pool, manifest, [racing], () => key),
      ensurePhisAddonGeneratedSecrets(pool, manifest, [racing], () => key),
    ]);
    expect(results.flat().filter((entry) => entry.name === "link-key")).toHaveLength(1);
  });

  it("does not report a Generated Required secret as missing", async () => {
    const pool = await requirePhiTestDatabase();
    expect(await findPhisAddonMissingSecrets(pool, manifest, [site.key])).toEqual([]);
  });
});
