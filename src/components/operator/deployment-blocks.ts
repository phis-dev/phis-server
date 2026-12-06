import type { OperationalMode } from "@/lib/operator-runtime";
import type { PhiStageWebServer } from "@/lib/server-proxy-record";
import {
  buildApacheConfig,
  buildCaddyConfig,
  buildCustomRuntimeNote,
  buildDockerCompose,
  buildNginxConfig,
  buildSystemdUnit,
  type SiteDeploymentRecord,
  type SiteDeploymentSettings,
} from "@/lib/site-deployment-config";

export type DeploymentBlockLabels = {
  dockerCompose: string;
  systemdUnit: string;
  customRuntime: string;
  nginxConfig: string;
  apacheConfig: string;
  caddyConfig: string;
};

type DeploymentBlock = { title: string; code: string; collapsed?: boolean };

/**
 * The runtime snippet for the mode, then the web server snippets: the one this stage runs open and first,
 * the others collapsed, since a stage moved to another server needs them too. Without a known server all
 * stay open in the old order, nginx first and Caddy last. TLS follows the stage's proxy record and applies
 * only to the server it names; the others have no certificate on this host.
 */
export function buildDeploymentBlocks(
  site: SiteDeploymentRecord,
  mode: OperationalMode,
  labels: DeploymentBlockLabels,
  siteSettings: SiteDeploymentSettings,
  webServer: PhiStageWebServer,
): DeploymentBlock[] {
  const runtime =
    mode === "docker"
      ? { title: labels.dockerCompose, code: buildDockerCompose(site, siteSettings) }
      : mode === "systemd"
        ? { title: labels.systemdUnit, code: buildSystemdUnit(site, siteSettings) }
        : { title: labels.customRuntime, code: buildCustomRuntimeNote(site, siteSettings) };
  const tls = (kind: NonNullable<PhiStageWebServer["kind"]>) => webServer.kind === kind && webServer.tls;
  const servers = [
    { kind: "nginx", title: labels.nginxConfig, code: buildNginxConfig(site, siteSettings, { tls: tls("nginx") }) },
    { kind: "apache", title: labels.apacheConfig, code: buildApacheConfig(site, siteSettings, { tls: tls("apache") }) },
    { kind: "caddy", title: labels.caddyConfig, code: buildCaddyConfig(site, siteSettings, { tls: tls("caddy") }) },
  ] as const;
  const block = ({ title, code }: (typeof servers)[number]) => ({ title, code });
  if (webServer.kind === null) {
    return [runtime, ...servers.map(block)];
  }
  const primary = servers.find((server) => server.kind === webServer.kind)!;
  const others = servers.filter((server) => server !== primary).map((server) => ({ ...block(server), collapsed: true }));
  return [runtime, block(primary), ...others];
}
