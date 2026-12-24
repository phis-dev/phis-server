import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PhisSiteBuildReport } from "@phis/contracts/site-host";

import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import {
  deletePhisSiteHostBuilds,
  PHIS_SITE_BUILD_HOSTS_MAX,
  PhisSiteBuildHostLimit,
  readPhisReportedSitePackageNames,
  readPhisRunningSitePackages,
  readPhisSiteBuildHosts,
  replacePhisSiteHostBuilds,
} from "./site-builds.mts";

const release = (releaseId: string, packages: string[], instances: string[]) => ({
  releaseId,
  buildId: `build-${releaseId}`,
  uiVersion: "1.0.0",
  siteCliVersion: "1.0.0",
  builtAt: "2026-01-02T03:04:05.000Z",
  packages: packages.map((name) => ({ name, version: "1.0.0" })),
  instances,
});
const report = (hostId: string, releases: PhisSiteBuildReport["releases"], development = false): PhisSiteBuildReport =>
  ({ hostId, development, releases });

describe("what a Site's hosts report, against PostgreSQL", () => {
  let site: PhiTestSite;
  let other: PhiTestSite;

  beforeAll(async () => {
    await dropPhiTestSites();
    site = await createPhiTestSite("builds");
    other = await createPhiTestSite("builds-other");
  });
  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("knows nothing before a report, and a report replaces its own host's rows alone", async () => {
    const pool = await requirePhiTestDatabase();
    expect(await readPhisReportedSitePackageNames(pool, site.id)).toBeNull();
    expect(await readPhisRunningSitePackages(pool, site.id)).toBeNull();

    await replacePhisSiteHostBuilds(pool, other.id, report("web1", [release("r1", ["@a/other"], ["single"])]));
    await replacePhisSiteHostBuilds(pool, site.id, report("web1", [
      release("r1", ["@a/old"], []), release("r2", ["@a/now"], ["1", "2"]),
    ]));
    await replacePhisSiteHostBuilds(pool, site.id, report("web2", [release("r3", ["@a/second"], ["single"])]));
    expect(await readPhisReportedSitePackageNames(pool, site.id)).toEqual(new Set(["@a/old", "@a/now", "@a/second"]));
    expect((await readPhisRunningSitePackages(pool, site.id))?.map((entry) => entry.name).sort()).toEqual(["@a/now", "@a/second"]);

    await replacePhisSiteHostBuilds(pool, site.id, report("web1", [release("r4", [], ["1"])]));
    expect((await readPhisSiteBuildHosts(pool, site.id)).map((host) => [host.hostId, host.releases.map((entry) => entry.releaseId)]))
      .toEqual([["web1", ["r4"]], ["web2", ["r3"]]]);
    expect((await readPhisSiteBuildHosts(pool, other.id))[0]!.releases[0]!.packages).toEqual([{ name: "@a/other", version: "1.0.0" }]);

    expect(await deletePhisSiteHostBuilds(pool, site.id, "web2")).toBe(1);
    expect(await deletePhisSiteHostBuilds(pool, site.id, "web2")).toBe(0);
    expect(await readPhisRunningSitePackages(pool, site.id)).toEqual([]);
  });

  it("holds a bounded number of hosts per Site, and a held host may still report", async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query("DELETE FROM phis.site_builds WHERE site_id = $1", [site.id]);
    for (let index = 0; index < PHIS_SITE_BUILD_HOSTS_MAX; index += 1) {
      await replacePhisSiteHostBuilds(pool, site.id, report(`host${index}`, [release("r1", [], ["single"])]));
    }
    await expect(replacePhisSiteHostBuilds(pool, site.id, report("one-more", [release("r1", [], [])])))
      .rejects.toThrow(PhisSiteBuildHostLimit);
    await replacePhisSiteHostBuilds(pool, site.id, report("host0", [release("r2", [], ["single"])]));
    expect(await readPhisSiteBuildHosts(pool, site.id)).toHaveLength(PHIS_SITE_BUILD_HOSTS_MAX);
    await pool.query("DELETE FROM phis.site_builds WHERE site_id = $1", [site.id]);
  });

  it("counts a kept release as holding its packages and not as running them, a development server's as running", async () => {
    const pool = await requirePhiTestDatabase();
    await replacePhisSiteHostBuilds(pool, site.id, report("web1", [release("r1", ["@a/kept"], [])]));
    expect(await readPhisReportedSitePackageNames(pool, site.id)).toEqual(new Set(["@a/kept"]));
    expect(await readPhisRunningSitePackages(pool, site.id)).toBeNull();
    await replacePhisSiteHostBuilds(pool, site.id, report("web1", [release("dev", ["@a/dev"], [])], true));
    expect(await readPhisRunningSitePackages(pool, site.id)).toEqual([{ name: "@a/dev", version: "1.0.0" }]);
  });
});
