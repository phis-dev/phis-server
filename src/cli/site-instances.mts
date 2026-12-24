import { readFileSync } from "node:fs";
import path from "node:path";

import {
  resolvePrimaryInstance,
  normalizePhisSiteHostName,
  resolveSiteInstances,
  resolveSiteLocalInstanceCount,
  PHIS_SITE_INSTANCE_PORT_STEP,
  type SiteDeploymentRecord,
  type SiteDeploymentSettings,
  type SiteLocalInstance,
} from "../lib/site-deployment-config.ts";

/**
 * A Site's numbered instances as `phis site config` checks them before it renders: the number the
 * configuration says, and ports nothing else on their host holds. What runs the instances is `phis-site`
 * (package `@phis/site-cli`) on the Site's host.
 */

/**
 * How many instances the Site's template unit on this host numbers (`phis-site-<key>@.service`, its
 * `PHIS_SITE_PORT_<n>` list), 0 where there is none. Until 0.18 `--instances <n>` named the number with every
 * render and nothing stored it, so the unit an operator installed then is what still says it.
 */
export function countPhisSiteUnitInstances(siteKey: string, unitDirectory = "/etc/systemd/system") {
  let unit: string;
  try {
    unit = readFileSync(path.join(unitDirectory, `phis-site-${siteKey}@.service`), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  return new Set([...unit.matchAll(/\bPHIS_SITE_PORT_(\d+)=/gu)].map((match) => match[1])).size;
}

/**
 * Refuses to render one instance for a Site whose installed unit numbers several and whose configuration says
 * nothing: the Site would lose the others without a word.
 */
export function assertPhisSiteInstancesConfigured(siteKey: string, configuredCount: number, unitDirectory?: string) {
  if (configuredCount > 1) return;
  const installed = countPhisSiteUnitInstances(siteKey, unitDirectory);
  if (installed < 2) return;
  throw new Error(
    `This host's phis-site-${siteKey}@.service numbers ${installed} instances, and no `
      + `sites.overrides.${siteKey}.localInstances says so, so these files would be for one. Run `
      + `phis site config set instances --key ${siteKey} --count ${installed}, or, if the Site is to run one, `
      + `disable its numbered units and remove /etc/systemd/system/phis-site-${siteKey}@.service first.`,
  );
}

/** A port on a host that something else listens on: another Site's instance, or a Core stage. */
export type PhisTakenPort = { host: string; port: number; owner: string };

/**
 * The ports other Sites take: every configured instance's, and those of the numbered instances
 * (`sites.overrides.<key>.localInstances`, port + 100 * (n - 1) on the primary's host). Each with its host,
 * as Sites on different machines may use one port number.
 */
export function listPhisOtherSitesPorts(
  site: Pick<SiteDeploymentRecord, "key">,
  others: readonly SiteDeploymentRecord[],
  settings: SiteDeploymentSettings | undefined,
): PhisTakenPort[] {
  const taken: PhisTakenPort[] = [];
  for (const other of others) {
    if (other.key === site.key) continue;
    for (const instance of resolveSiteInstances(other, settings)) {
      if (instance.port !== null) {
        taken.push({ host: normalizePhisSiteHostName(instance.host), port: instance.port, owner: `Site ${other.key}` });
      }
    }
    const count = resolveSiteLocalInstanceCount(other, settings);
    const primary = resolvePrimaryInstance(other, settings);
    if (count === 1 || primary.port === null) continue;
    for (let number = 2; number <= count; number += 1) {
      taken.push({
        host: normalizePhisSiteHostName(primary.host),
        port: primary.port + PHIS_SITE_INSTANCE_PORT_STEP * (number - 1),
        owner: `instance ${number} of Site ${other.key}`,
      });
    }
  }
  return taken;
}

/**
 * The first of the numbered instances' ports that something else on their host takes -- an other Site's
 * instance, numbered ones included, or a Core stage -- as the error that names both; null where none does. A
 * Site whose ports lie closer than that sets its instances' ports itself (`phis site config add`).
 */
export function findPhisSiteInstancePortClash(
  site: Pick<SiteDeploymentRecord, "key">,
  instances: readonly SiteLocalInstance[],
  taken: readonly PhisTakenPort[],
) {
  for (const instance of instances) {
    const host = normalizePhisSiteHostName(instance.host);
    const clash = taken.find((entry) => entry.port === instance.port && entry.host === host);
    if (clash) return `Instance ${instance.number} of ${site.key} would listen on ${instance.port}, the port of ${clash.owner}.`;
  }
  return null;
}
