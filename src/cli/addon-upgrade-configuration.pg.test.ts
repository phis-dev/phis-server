import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { refreshPhisAddonConfigurationStatuses } from "../db/server-addon-settings.mts";
import { readPhisAddonSiteStates, setPhisAddonSiteEnabled } from "../db/server-addon-sites.mts";
import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { installAddon, previewAddonConfiguration, readInstalledAddonSettings, upgradeAddon } from "./addons.mts";

/**
 * An upgrade that adds a mandatory setting.
 *
 * Incident 2026-12-13: a release declared new mandatory seller settings, the stored status stayed "ready",
 * and the next `addon config` flipped it to "missing" and took the Add-on's module off the Site. The
 * preview names it at upgrade; reconcile writes it against the new manifest.
 */

const ADDON = "@pgtest/upgrade-config";

function manifest(packageVersion: string, settings: unknown[]) {
  return {
    manifestVersion: 1, name: "Test Add-on",
    addonId: ADDON,
    packageName: ADDON,
    packageVersion,
    levels: 15,
    sourceLocale: "en",
    levelDescriptions: { member: "Read.", author: "Add.", editor: "Change.", manager: "Manage." },
    serverAbi: "^1",
    capabilities: [],
    serviceProviders: [],
    requiredCoreCapabilities: ["@phis/server/data:v1"],
    apiRoutes: [],
    hooks: [],
    jobs: [],
    settings,
    schema: {
      descriptorVersion: 1,
      version: 1,
      tables: [{
        name: "offer",
        siteScoped: true,
        columns: [{ name: "id", type: "identity" }, { name: "capacity", type: "integer" }],
        primaryKey: ["id"],
      }],
    },
    queries: { parameters: {}, queries: [] },
    migrationVersion: 1,
  };
}

const sellerName = { name: "seller-name", type: "text", description: "Seller.", required: true };
const sellerCity = { name: "seller-city", type: "text", description: "City.", required: true };
const optional = { name: "footer", type: "text", description: "Footer.", default: "" };
// No default and not required: an unanswered one is read as null and blocks nothing.
const unanswered = { name: "bic", type: "text", description: "BIC." };

describe("configuration status across an upgrade", () => {
  const roots: string[] = [];
  let pool: Pool;
  let site: PhiTestSite;

  beforeAll(async () => {
    pool = await requirePhiTestDatabase();
    site = await createPhiTestSite("addon-upgrade-config");
    await pool.query(
      `INSERT INTO phis.server_addons
         (addon_id, package_name, package_version, server_abi, manifest_digest,
          migration_version, release_build_id, flags)
       VALUES ($1, $1, '0.0.0', '^1', 'pgtest', 0, 'pgtest', 0)
       ON CONFLICT (addon_id) DO NOTHING`,
      [ADDON],
    );
  });

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
    await pool.query(`DELETE FROM phis.site_server_addons WHERE addon_id = $1`, [ADDON]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM phis.server_addons WHERE addon_id = $1`, [ADDON]);
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  async function artifact(root: string, value: unknown) {
    const directory = await mkdtemp(path.join(root, "artifact-"));
    const file = path.join(directory, "addon.mjs");
    await writeFile(file, `export const phisAddon = { manifest: ${JSON.stringify(value)} };\n`);
    return file;
  }

  async function installed(settings: unknown[]) {
    const root = await mkdtemp(path.join(tmpdir(), "phis-addon-upgrade-config-"));
    roots.push(root);
    await mkdir(path.join(root, "config"), { recursive: true });
    await installAddon(root, new Map([["artifact", await artifact(root, manifest("1.0.0", settings))]]));
    // A Site that asked for it while everything it declared was answered.
    await setPhisAddonSiteEnabled(pool, { addonId: ADDON, siteId: site.id, enabled: true, configurationStatus: "ready" });
    await pool.query(
      `UPDATE phis.site_server_addons SET configuration_json = '{"seller-name":"Acme"}'::jsonb WHERE addon_id = $1`,
      [ADDON],
    );
    return root;
  }

  async function upgrade(root: string, version: string, settings: unknown[]) {
    await upgradeAddon(root, new Map([
      ["addon", ADDON],
      ["artifact", await artifact(root, manifest(version, settings))],
    ]));
  }

  it("names the new mandatory setting at upgrade, and writes missing at reconcile", async () => {
    const root = await installed([sellerName]);
    expect(await previewAddonConfiguration(root, pool, ADDON)).toEqual([]);

    await upgrade(root, "1.1.0", [sellerName, sellerCity]);

    // Upgrade reads, it does not write: the status stays what the running release was told.
    expect(await previewAddonConfiguration(root, pool, ADDON)).toEqual([
      { addonId: ADDON, siteId: site.id, stored: "ready", current: "missing", missing: ["seller-city"] },
    ]);
    expect((await readPhisAddonSiteStates(pool, ADDON))[0]!.configurationStatus).toBe("ready");

    // What reconcile does with the new manifest.
    const changed = await refreshPhisAddonConfigurationStatuses(pool, {
      addonId: ADDON,
      declared: readInstalledAddonSettings(root, ADDON),
    });
    expect(changed).toEqual([{ siteId: site.id, stored: "ready", current: "missing", missing: ["seller-city"] }]);
    expect((await readPhisAddonSiteStates(pool, ADDON))[0]!.configurationStatus).toBe("missing");
    // Check and list keep showing it until the value is set.
    expect(await previewAddonConfiguration(root, pool)).toHaveLength(1);
  });

  it("keeps ready when the upgrade adds nothing mandatory", async () => {
    const root = await installed([sellerName]);
    await upgrade(root, "1.1.0", [sellerName, optional, unanswered]);
    expect(await previewAddonConfiguration(root, pool, ADDON)).toEqual([]);
    expect(await refreshPhisAddonConfigurationStatuses(pool, {
      addonId: ADDON,
      declared: readInstalledAddonSettings(root, ADDON),
    })).toEqual([]);
    expect((await readPhisAddonSiteStates(pool, ADDON))[0]!.configurationStatus).toBe("ready");
  });
});
