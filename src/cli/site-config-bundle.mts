/**
 * `phis site config bundle`: every file the operator puts on a Site's host, each with the path it belongs
 * at, and an `install.sh` that puts them there. What root installs comes from the operator's configuration
 * alone, never from a file the Site's account writes.
 */
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PHIS_SITE_HOST_DIRECTORY } from "@phis/contracts/site-host";

import type { PhiProxyKind } from "../lib/server-proxy-record.ts";
import {
  renderSiteConfig,
  resolveSiteBuildUnitName,
  resolveSiteLocalInstanceCount,
  resolveSiteSliceName,
  type SiteDeploymentRecord,
  type SiteDeploymentSettings,
  type SiteRenderOptions,
} from "../lib/site-deployment-config.ts";

export type PhisSiteConfigBundleFile = { name: string; target: string; content: string };

export function buildPhisSiteConfigBundle(input: {
  site: SiteDeploymentRecord;
  settings: SiteDeploymentSettings | undefined;
  webServer: PhiProxyKind;
  tls: boolean;
  inaccessiblePaths: readonly string[];
}): PhisSiteConfigBundleFile[] {
  const { site, settings, webServer } = input;
  const options: SiteRenderOptions = { tls: input.tls, inaccessiblePaths: input.inaccessiblePaths };
  const unit = resolveSiteLocalInstanceCount(site, settings) > 1 ? `phis-site-${site.key}@.service` : `phis-site-${site.key}.service`;
  const web = {
    nginx: { name: `phis-site-${site.key}.nginx.conf`, target: `/etc/nginx/sites-available/phis-site-${site.key}` },
    apache: { name: `phis-site-${site.key}.apache.conf`, target: `/etc/apache2/sites-available/phis-site-${site.key}.conf` },
    caddy: { name: `phis-site-${site.key}.caddy`, target: `/etc/caddy/Caddyfile.d/phis-site-${site.key}.caddy` },
  }[webServer];
  const files: Array<{ name: string; target: string; kind: Parameters<typeof renderSiteConfig>[0] }> = [
    { name: `${site.key}.json`, target: `${PHIS_SITE_HOST_DIRECTORY}/${site.key}.json`, kind: "host" },
    { name: resolveSiteSliceName(site.key), target: `/etc/systemd/system/${resolveSiteSliceName(site.key)}`, kind: "slice" },
    { name: resolveSiteBuildUnitName(site.key), target: `/etc/systemd/system/${resolveSiteBuildUnitName(site.key)}`, kind: "build" },
    { name: unit, target: `/etc/systemd/system/${unit}`, kind: "systemd" },
    { name: `60-phis-site-${site.key}.rules`, target: `/etc/polkit-1/rules.d/60-phis-site-${site.key}.rules`, kind: "polkit" },
    { ...web, kind: webServer },
  ];
  return files.map(({ name, target, kind }) => {
    const content = renderSiteConfig(kind, site, settings, options);
    return { name, target, content: content.endsWith("\n") ? content : `${content}\n` };
  });
}

/** A path as one shell word; a slice's name holds a backslash. */
function quote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function renderInstallScript(files: readonly PhisSiteConfigBundleFile[]) {
  return `#!/bin/sh
# As root, on the Site's host: puts each file of this directory where it belongs. Reloads and enables nothing.
set -eu
cd "$(dirname "$0")"
${files.map((file) => `install -D -m 0644 -o root -g root ${quote(file.name)} ${quote(file.target)}`).join("\n")}
echo "Installed. When the Site's release links stand: systemctl daemon-reload, enable the units, then reload the web server."
`;
}

/**
 * Root runs the bundle's `install.sh`, so nobody else may be able to replace it: the directory belongs to the
 * caller, only the caller can write it, and it is no link somebody else laid. Windows has neither owners nor
 * modes of this kind, and no `install.sh` runs there.
 */
function assertCallersOwnDirectory(directory: string) {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const info = lstatSync(directory);
  const problem = !info.isDirectory()
    ? "is not a directory"
    : info.uid !== uid
      ? `belongs to uid ${info.uid}, not to you`
      : (info.mode & 0o022) !== 0
        ? "can be written by other accounts"
        : null;
  if (problem) {
    throw new Error(`${directory} ${problem}; root runs what lies in a bundle, so name a new directory, e.g. one of mktemp -d.`);
  }
}

/** Writes the bundle into `directory`, which must be new or an empty one of the caller's; answers what it wrote. */
export function writePhisSiteConfigBundle(directory: string, files: readonly PhisSiteConfigBundleFile[]) {
  const target = path.resolve(directory);
  mkdirSync(target, { recursive: true, mode: 0o755 });
  assertCallersOwnDirectory(target);
  if (readdirSync(target).length > 0) throw new Error(`${target} is not empty; name a new directory.`);
  for (const file of files) writeFileSync(path.join(target, file.name), file.content, { mode: 0o644, flag: "wx" });
  writeFileSync(path.join(target, "install.sh"), renderInstallScript(files), { mode: 0o755, flag: "wx" });
  return target;
}
