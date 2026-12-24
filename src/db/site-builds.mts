/**
 * What a Site's hosts hold of it (`phis.site_builds`), as each reports it (`POST /api/v1/site/build-report`):
 * the releases, their Module packages and the instances that run them. Read by the routes, by the Module
 * media delete guard and by `phis`, so it takes its connection from the caller.
 *
 * The Site says this about itself. It decides what may be deleted or imported for that Site alone; no right
 * may ever hang on it.
 */
import type { PhisSiteBuildPackage, PhisSiteBuildReport, PhisSiteBuildState } from "@phis/contracts/site-host";
import type { Pool, PoolClient } from "pg";

import { withPoolTransaction } from "../lib/db-transaction.ts";

type DbQueryable = Pick<PoolClient, "query">;

/** `site_builds.flags`. */
export const PHIS_SITE_BUILD_DEVELOPMENT_FLAG = 1;

/** A release some instance runs; a development server's counts too, as it keeps no releases it could switch to. */
const RUNNING = `(cardinality(instance_ids) > 0 OR (flags & ${PHIS_SITE_BUILD_DEVELOPMENT_FLAG}) <> 0)`;

/** How many hosts of one Site are held: a host id is the reporter's own word, and each may hold 60 releases. */
export const PHIS_SITE_BUILD_HOSTS_MAX = 32;

/** A new host's report where the Site already holds `PHIS_SITE_BUILD_HOSTS_MAX` others. */
export class PhisSiteBuildHostLimit extends Error {
  constructor() {
    super(
      `The Site holds reports of ${PHIS_SITE_BUILD_HOSTS_MAX} hosts, the most there can be; `
        + "remove a retired one first (phis site builds forget).",
    );
  }
}

/** Replaces everything this host reported before with `report`, and answers when it was recorded. */
export async function replacePhisSiteHostBuilds(pool: Pool, siteId: number, report: PhisSiteBuildReport) {
  return withPoolTransaction(pool, async (client) => {
    // One report of a Site at a time: two of one host would meet in the primary key, two new hosts pass the limit.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`phis.site_builds:${siteId}`]);
    const { rows: [others] } = await client.query<{ hosts: string }>(
      "SELECT count(DISTINCT host_id) AS hosts FROM phis.site_builds WHERE site_id = $1 AND host_id <> $2",
      [siteId, report.hostId],
    );
    if (Number(others?.hosts ?? 0) >= PHIS_SITE_BUILD_HOSTS_MAX) throw new PhisSiteBuildHostLimit();
    await client.query("DELETE FROM phis.site_builds WHERE site_id = $1 AND host_id = $2", [siteId, report.hostId]);
    await client.query(
      `INSERT INTO phis.site_builds
         (site_id, host_id, release_id, build_id, ui_version, site_cli_version, packages_json, instance_ids, flags, built_at)
       SELECT $1, $2, r."releaseId", r."buildId", r."uiVersion", r."siteCliVersion", r.packages,
              ARRAY(SELECT jsonb_array_elements_text(r.instances))::varchar(16)[], $3, r."builtAt"
         FROM jsonb_to_recordset($4::jsonb) AS r("releaseId" text, "buildId" text, "uiVersion" text,
           "siteCliVersion" text, packages jsonb, instances jsonb, "builtAt" timestamptz)`,
      [siteId, report.hostId, report.development ? PHIS_SITE_BUILD_DEVELOPMENT_FLAG : 0, JSON.stringify(report.releases)],
    );
    const { rows: [now] } = await client.query<{ now: Date }>("SELECT NOW() AS now");
    return now!.now.toISOString();
  });
}

type SiteBuildRow = {
  host_id: string;
  release_id: string;
  build_id: string;
  ui_version: string;
  site_cli_version: string;
  packages_json: PhisSiteBuildPackage[];
  instance_ids: string[];
  flags: number;
  built_at: Date;
  reported_at: Date;
};

/** Every host of the Site, by name, each with its releases from the newest. */
export async function readPhisSiteBuildHosts(db: DbQueryable, siteId: number): Promise<PhisSiteBuildState["hosts"]> {
  const { rows } = await db.query<SiteBuildRow>(
    `SELECT host_id, release_id, build_id, ui_version, site_cli_version, packages_json,
            instance_ids::text[] AS instance_ids, flags, built_at, reported_at
       FROM phis.site_builds
      WHERE site_id = $1
      ORDER BY host_id, built_at DESC, release_id`,
    [siteId],
  );
  const hosts = new Map<string, SiteBuildRow[]>();
  for (const row of rows) hosts.set(row.host_id, [...(hosts.get(row.host_id) ?? []), row]);
  return [...hosts].map(([hostId, releases]) => ({
    hostId,
    development: (releases[0]!.flags & PHIS_SITE_BUILD_DEVELOPMENT_FLAG) !== 0,
    reportedAt: releases[0]!.reported_at.toISOString(),
    releases: releases.map((row) => ({
      releaseId: row.release_id,
      buildId: row.build_id,
      uiVersion: row.ui_version,
      siteCliVersion: row.site_cli_version,
      builtAt: row.built_at.toISOString(),
      packages: row.packages_json,
      instances: row.instance_ids,
    })),
  }));
}

/** The host's reports of the Site, gone; how many releases that was. */
export async function deletePhisSiteHostBuilds(db: DbQueryable, siteId: number, hostId: string) {
  const { rowCount } = await db.query("DELETE FROM phis.site_builds WHERE site_id = $1 AND host_id = $2", [siteId, hostId]);
  return rowCount ?? 0;
}

/** The names any reported release of the Site holds, running or kept; null where no host has reported. */
export async function readPhisReportedSitePackageNames(db: DbQueryable, siteId: number): Promise<Set<string> | null> {
  const { rows: [found] } = await db.query<{ reported: boolean; names: string[] | null }>(
    `SELECT count(*) > 0 AS reported,
            (SELECT array_agg(DISTINCT package->>'name')
               FROM phis.site_builds b, jsonb_array_elements(b.packages_json) AS package
              WHERE b.site_id = $1) AS names
       FROM phis.site_builds
      WHERE site_id = $1`,
    [siteId],
  );
  return found?.reported ? new Set(found.names ?? []) : null;
}

/**
 * The packages of the releases the Site runs, on every host: what an export states and an import compares
 * with. Null where no host has reported a running release, so what the Site is built with is unknown.
 */
export async function readPhisRunningSitePackages(db: DbQueryable, siteId: number): Promise<PhisSiteBuildPackage[] | null> {
  const { rows: [found] } = await db.query<{ running: boolean; packages: PhisSiteBuildPackage[] | null }>(
    `SELECT count(*) > 0 AS running,
            (SELECT jsonb_agg(DISTINCT jsonb_build_object('name', package->>'name', 'version', package->>'version'))
               FROM phis.site_builds b, jsonb_array_elements(b.packages_json) AS package
              WHERE b.site_id = $1 AND ${RUNNING}) AS packages
       FROM phis.site_builds
      WHERE site_id = $1 AND ${RUNNING}`,
    [siteId],
  );
  return found?.running ? found.packages ?? [] : null;
}
