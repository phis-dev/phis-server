/**
 * `phis site builds list|forget`: what each host of a Site reported it holds (`phis.site_builds`), and the
 * removal of a host's report -- a host that was retired reports no more, and what it last said would keep
 * its Module packages in use.
 */
import type { Pool } from "pg";

import { deletePhisSiteHostBuilds, readPhisSiteBuildHosts } from "../db/site-builds.mts";
import { toPhiPrintable } from "../lib/helpers/control-characters.ts";

/** Without `--not-reported-since`: a host silent for this long is marked. */
const SILENT_AFTER_DAYS = 30;

function readSilentSince(value: string | undefined, now: Date) {
  if (value === undefined) return new Date(now.getTime() - SILENT_AFTER_DAYS * 86_400_000);
  const time = /^\d{4}-\d{2}-\d{2}(T|$)/u.test(value) ? new Date(value) : null;
  if (!time || Number.isNaN(time.getTime())) {
    throw new Error(`--not-reported-since takes a date or time (2026-01-31, 2026-01-31T12:00:00Z), not "${value}".`);
  }
  return time;
}

export async function runPhisSiteBuildsCommand(input: {
  action: string | undefined;
  pool: Pool;
  site: { id: number; key: string };
  host: string | undefined;
  /** `list`: hosts whose last report is older than this are marked. */
  notReportedSince?: string;
  json: boolean;
  printJson: (value: unknown) => void;
}) {
  const { action, pool, site, json } = input;
  if (action === "list") {
    const since = readSilentSince(input.notReportedSince, new Date());
    const hosts = (await readPhisSiteBuildHosts(pool, site.id))
      .map((host) => ({ ...host, silent: new Date(host.reportedAt).getTime() < since.getTime() }));
    if (json) {
      input.printJson({ ok: true, action: "site.builds.list", site: site.key, hosts });
      return;
    }
    if (hosts.length === 0) console.log(`No host of ${site.key} has reported a build.`);
    for (const host of hosts) {
      console.log(`${toPhiPrintable(host.hostId)}${host.development ? "  development" : ""}  reported ${host.reportedAt}`);
      // What it last said still counts: the operator decides whether it is retired.
      if (host.silent) {
        console.log(`  no report since ${since.toISOString()}; if this host is retired: phis site builds forget --site ${site.key} --host ${host.hostId}`);
      }
      for (const release of host.releases) {
        console.log(toPhiPrintable(`  ${release.releaseId}  ui ${release.uiVersion}  built ${release.builtAt}  ${release.instances.length > 0 ? `runs on ${release.instances.join(", ")}` : "kept"}`));
        for (const entry of release.packages) console.log(`    ${toPhiPrintable(`${entry.name}@${entry.version}`)}`);
      }
    }
    return;
  }
  if (action !== "forget") throw new Error("Unsupported site builds command; use list or forget.");
  if (!input.host) throw new Error("Missing --host.");
  const removed = await deletePhisSiteHostBuilds(pool, site.id, input.host);
  if (removed === 0) throw new Error(`${input.host} has reported nothing for ${site.key}.`);
  if (json) {
    input.printJson({ ok: true, action: "site.builds.forget", site: site.key, host: input.host, releases: removed });
    return;
  }
  console.log(`Forgot the ${removed} release(s) ${input.host} reported for ${site.key}.`);
}
