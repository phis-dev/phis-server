import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveSiteLocalInstances, type SiteDeploymentRecord } from "../lib/site-deployment-config.ts";
import {
  assertPhisSiteInstancesConfigured,
  countPhisSiteUnitInstances,
  findPhisSiteInstancePortClash,
  listPhisOtherSitesPorts,
} from "./site-instances.mts";

describe("a Site's numbered instances and their ports", () => {
  const settings = { sourcePathRoot: "/srv/phis/sites", basePort: 53000 };

  it("refuses an instance port another Site's instance, numbered or not, or Core listens on", async () => {
    const site: SiteDeploymentRecord = { id: 1, key: "acme", name: "ACME", hostname: "acme.test" };
    const shop: SiteDeploymentRecord = { id: 201, key: "shop", name: "Shop", hostname: "shop.test" };
    const blog: SiteDeploymentRecord = { id: 2, key: "blog", name: "Blog", hostname: "blog.test" };
    // blog runs two numbered instances here: 53002 and 53102.
    const configured = { ...settings, overrides: { blog: { localInstances: 2 } } };
    const taken = listPhisOtherSitesPorts(site, [site, shop, blog], configured);
    expect(taken).toEqual(expect.arrayContaining([
      { host: "localhost", port: 53201, owner: "Site shop" },
      { host: "localhost", port: 53002, owner: "Site blog" },
      { host: "localhost", port: 53102, owner: "instance 2 of Site blog" },
    ]));
    expect(taken.some((entry) => entry.owner.includes("acme"))).toBe(false);

    const three = resolveSiteLocalInstances(site, configured, 3);
    expect(findPhisSiteInstancePortClash(site, three, taken)).toBe("Instance 3 of acme would listen on 53201, the port of Site shop.");
    expect(findPhisSiteInstancePortClash(site, resolveSiteLocalInstances(site, configured, 2), taken)).toBeNull();

    // blog's own numbered instances collide with a Site whose port is one of theirs.
    const other: SiteDeploymentRecord = { id: 102, key: "late", name: "Late", hostname: "late.test" };
    const lateTaken = listPhisOtherSitesPorts(other, [site, blog, other], configured);
    expect(findPhisSiteInstancePortClash(other, resolveSiteLocalInstances(other, configured, 1), lateTaken))
      .toBe("Instance 1 of late would listen on 53102, the port of instance 2 of Site blog.");

    // Core's port.
    expect(findPhisSiteInstancePortClash(site, three, [{ host: "localhost", port: 53101, owner: "Core (/srv/phis/stages/prod)" }]))
      .toBe("Instance 2 of acme would listen on 53101, the port of Core (/srv/phis/stages/prod).");
    // One port number on two machines is two ports.
    const elsewhere = { ...configured, overrides: { ...configured.overrides, shop: { instances: [{ host: "10.0.0.2", port: 53201 }] } } };
    expect(findPhisSiteInstancePortClash(site, three, listPhisOtherSitesPorts(site, [site, shop], elsewhere))).toBeNull();
  });
});

describe("a Site whose instances were numbered with --instances", () => {
  let units: string;
  beforeEach(() => {
    units = mkdtempSync(path.join(os.tmpdir(), "phis-units-"));
  });
  afterEach(() => {
    rmSync(units, { recursive: true, force: true });
  });
  const template = "Environment=PHIS_SITE_PORT_1=52007 PHIS_SITE_PORT_2=52107\nExecStart=/usr/bin/env PORT=${PHIS_SITE_PORT_%i} node\n";

  it("is not rendered as one instance: the command that stores the number is named", () => {
    writeFileSync(path.join(units, "phis-site-shop@.service"), template);
    expect(countPhisSiteUnitInstances("shop", units)).toBe(2);
    expect(() => assertPhisSiteInstancesConfigured("shop", 1, units))
      .toThrow(/phis site config set instances --key shop --count 2/u);
    expect(() => assertPhisSiteInstancesConfigured("shop", 2, units)).not.toThrow();
  });

  it("changes nothing for a Site without such a unit", () => {
    expect(countPhisSiteUnitInstances("shop", units)).toBe(0);
    expect(() => assertPhisSiteInstancesConfigured("shop", 1, units)).not.toThrow();
  });
});
