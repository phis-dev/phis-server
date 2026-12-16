import { PHIS_SITE_READY_PATH } from "@phis/contracts/http";

import { PHIS_DEFAULT_SITE_INSTANCE_ROOT, PHIS_DEFAULT_SITE_SOURCE_ROOT } from "./host-layout.ts";
import { PHIS_SITE_CREDENTIAL_FILE, PHIS_SITE_CREDENTIAL_NAME } from "./site-credential-names.ts";
import {
  PHI_ACME_WEBROOT,
  renderApacheAcmeChallenge,
  renderApacheHttpsRedirect,
  renderApacheSslLines,
  renderNginxAcmeChallenge,
  renderNginxHttpsRedirect,
  renderNginxSslLines,
} from "./proxy-tls-blocks.ts";
import { renderCaddySiteBlock } from "./caddy-blocks.ts";

const DEFAULT_LOCAL_HOST = "localhost";
const DEFAULT_INSTANCE_PORT_BASE = 52000;

/** `sites.staticPoolReleases`: how many of the newest releases a Site's static pool keeps (site-static-pool.mts). */
export const PHIS_STATIC_POOL_RELEASES_DEFAULT = 3;
export const PHIS_STATIC_POOL_RELEASES_MIN = 1;
export const PHIS_STATIC_POOL_RELEASES_MAX = 50;
/** The static pool's directory in the Site's source directory, unless `sites.staticPoolPathRoot` is set. */
export const PHIS_SITE_STATIC_POOL_DIRECTORY = "static-pool";

/** `--instances`: at most this many instances of one Site on one host. */
export const PHIS_SITE_INSTANCES_MAX = 16;
/** Instance n of a Site listens on its port plus (n - 1) times this, as PHIS-SITE-HOST-ARCHITECTURE's 53007/53107. */
export const PHIS_SITE_INSTANCE_PORT_STEP = 100;
/** How long a stopping instance may finish the requests it has (Next closes its listener on SIGTERM first). */
const SITE_STOP_TIMEOUT_SECONDS = 30;
const DEFAULT_NGINX_CLIENT_MAX_BODY_SIZE = "2g";
/** The same limit in Caddy's units. */
const DEFAULT_CADDY_MAX_BODY_SIZE = "2GB";

export type SiteDeploymentRecord = {
  id: number;
  key: string;
  name: string;
  hostname: string;
  enabled?: boolean;
  publicBaseUrl?: string;
  supportEmail?: string;
  sourceLocale?: string;
  defaultLocale?: string;
  availableLocales?: Array<string | { code: string }>;
  mailFrom?: string;
  contactRecipient?: string;
};

export type SiteConfigTarget =
  | "nginx"
  | "apache"
  | "caddy"
  | "systemd"
  | "docker-compose"
  | "runtime";

export type SiteLocation = {
  host: string;
  port: number | null;
  path: string;
};

export type SiteRuntimeSummary = {
  db: {
    key: string;
    name: string;
    hostname: string;
    enabled: boolean;
    publicBaseUrl: string | null;
    supportEmail: string | null;
    defaultLocale: string | null;
    availableLocales: string[];
    mailFrom: string | null;
    contactRecipient: string | null;
  };
  config: {
    sourceLocale: string | null;
    source?: SiteLocation;
    instances: SiteLocation[];
  };
};

export type SiteLocationOverride = {
  host?: string;
  port?: number;
  path?: string;
};

export type SiteDeploymentOverride = {
  sourceLocale?: string;
  source?: SiteLocationOverride;
  instances?: SiteLocationOverride[];
  /** The Linux account the Site's unit runs as (`resolveSiteServiceAccount`). */
  user?: string;
  /** The unit's group; the account's own group where unset. */
  group?: string;
};

export type SiteDeploymentSettings = {
  sourcePathRoot?: string;
  instancePathRoot?: string;
  basePort?: number;
  staticPoolPathRoot?: string;
  staticPoolReleases?: number;
  overrides?: Record<string, SiteDeploymentOverride>;
};

export type SiteRenderOptions = {
  useSource?: boolean;
  /** Which instance a systemd unit is for, as `phis site config runtime` numbers them. */
  instanceIndex?: number;
  /**
   * `--instances <n>`: n numbered instances of the Site on this host (`resolveSiteLocalInstances`), one
   * systemd template unit for all of them and a web server pool over all of them.
   */
  instances?: number;
  /**
   * nginx and Apache: serve the Site on 443 and redirect port 80 there, the way `phis proxy tls` serves
   * the server. Set when the stage's proxy record says `tls: true`, so a Site behind that web server
   * matches it. Caddy: the site address is the bare host name, which Caddy serves over HTTPS with a
   * certificate it obtains itself; without it the address is `http://<host>`.
   */
  tls?: boolean;
  /**
   * systemd: the Core's directories the Site's unit cannot see (`InaccessiblePaths=`): the stage root and
   * every Local media root (`resolveSiteUnitInaccessiblePaths`). Required for the systemd target, so no
   * unit is ever rendered that silently leaves them open.
   */
  inaccessiblePaths?: readonly string[];
};

/**
 * The certificate command for a Site's host. The web server answers the challenge from the same webroot
 * `phis proxy tls` uses, so certbot needs no plugin and the snippet stays as written.
 */
function siteCertbotCommand(site: SiteDeploymentRecord) {
  return `certbot certonly --webroot -w ${PHI_ACME_WEBROOT} -d ${site.hostname}`;
}

function normalizeHost(host: string | undefined, fallback = DEFAULT_LOCAL_HOST) {
  const value = host?.trim();
  return value || fallback;
}

function normalizePathRoot(root: string | undefined, fallback: string) {
  const value = root?.trim();
  if (!value) {
    return fallback;
  }

  return value.replace(/\/+$/, "");
}

function resolveSiteOverride(site: SiteDeploymentRecord, settings?: SiteDeploymentSettings) {
  return settings?.overrides?.[site.key];
}

export function hasSiteSourceOverride(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
) {
  const override = resolveSiteOverride(site, settings)?.source;
  return Boolean(override?.host?.trim() || override?.port || override?.path?.trim());
}

/**
 * The Site's source directory from the configuration alone: what the commands that run on the Site's host
 * without the database (`phis site static`, `phis site actions-key`) need of the Site.
 */
export function resolveSiteSourcePath(site: Pick<SiteDeploymentRecord, "key">, settings?: SiteDeploymentSettings) {
  return resolveSiteOverride(site as SiteDeploymentRecord, settings)?.source?.path?.trim()
    || `${normalizePathRoot(settings?.sourcePathRoot, PHIS_DEFAULT_SITE_SOURCE_ROOT)}/${site.key}`;
}

export function resolveSiteSource(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
): SiteLocation {
  const override = resolveSiteOverride(site, settings)?.source;
  const path = resolveSiteSourcePath(site, settings);
  const port =
    override?.port && Number.isInteger(override.port) && override.port > 0
      ? override.port
      : settings?.basePort && Number.isInteger(settings.basePort) && settings.basePort > 0
        ? settings.basePort + site.id
        : DEFAULT_INSTANCE_PORT_BASE + site.id;

  return {
    host: normalizeHost(override?.host),
    port,
    path,
  };
}

function defaultInstancePath(site: Pick<SiteDeploymentRecord, "key">, settings?: SiteDeploymentSettings) {
  return `${normalizePathRoot(settings?.instancePathRoot, PHIS_DEFAULT_SITE_INSTANCE_ROOT)}/${site.key}`;
}

function buildDefaultInstance(site: SiteDeploymentRecord, settings?: SiteDeploymentSettings): SiteLocation {
  const portBase =
    settings?.basePort && Number.isInteger(settings.basePort) && settings.basePort > 0
      ? settings.basePort
      : DEFAULT_INSTANCE_PORT_BASE;
  return {
    host: DEFAULT_LOCAL_HOST,
    port: portBase + site.id,
    path: defaultInstancePath(site, settings),
  };
}

export function resolveSiteInstances(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
): SiteLocation[] {
  const overrideInstances = resolveSiteOverride(site, settings)?.instances;

  if (overrideInstances && overrideInstances.length > 0) {
    return overrideInstances.map((instance) => {
      const defaultInstance = buildDefaultInstance(site, settings);
      return {
        host: normalizeHost(instance.host ?? defaultInstance.host),
        port:
          instance.port && Number.isInteger(instance.port) && instance.port > 0
            ? instance.port
            : defaultInstance.port,
        path: instance.path?.trim() || defaultInstance.path,
      };
    });
  }

  return [buildDefaultInstance(site, settings)];
}

function isLocalHost(host: string) {
  return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host.trim().toLowerCase());
}

/**
 * The paths of the Site's instances on this host, from the configuration alone (no port, no Site row): the
 * links whose targets are the releases running here. The numbered ones beside them (`<path>@<n>`) are found
 * on disk (site-static-pool.mts).
 */
export function resolveSiteLocalInstancePaths(site: Pick<SiteDeploymentRecord, "key">, settings?: SiteDeploymentSettings) {
  const overrideInstances = resolveSiteOverride(site as SiteDeploymentRecord, settings)?.instances;
  const instances = overrideInstances && overrideInstances.length > 0
    ? overrideInstances.map((instance) => ({
      host: normalizeHost(instance.host ?? DEFAULT_LOCAL_HOST),
      path: instance.path?.trim() || defaultInstancePath(site, settings),
    }))
    : [{ host: DEFAULT_LOCAL_HOST, path: defaultInstancePath(site, settings) }];
  return instances.filter((instance) => isLocalHost(instance.host)).map((instance) => instance.path);
}

export function resolvePrimaryInstance(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
): SiteLocation {
  const instances = resolveSiteInstances(site, settings);
  const localInstance = instances.find((instance) => isLocalHost(instance.host));
  return localInstance ?? instances[0];
}

export type SiteLocalInstance = SiteLocation & { number: number; port: number };

/**
 * Several instances of one Site on this host, numbered from 1: instance n runs from `<instance path>@<n>`
 * -- a link of its own, so one instance can switch to a new release while the others still run the old
 * one -- and listens on the primary instance's port plus (n - 1) times `PHIS_SITE_INSTANCE_PORT_STEP`.
 * `phis site config systemd|nginx|apache|caddy --instances <n>` all number them this way.
 */
export function resolveSiteLocalInstances(
  site: SiteDeploymentRecord,
  settings: SiteDeploymentSettings | undefined,
  count: number,
): SiteLocalInstance[] {
  if (!Number.isInteger(count) || count < 1 || count > PHIS_SITE_INSTANCES_MAX) {
    throw new Error(`--instances takes a number from 1 to ${PHIS_SITE_INSTANCES_MAX}, not ${count}.`);
  }
  const primary = resolvePrimaryInstance(site, settings);
  if (!isLocalHost(primary.host)) {
    throw new Error(`Site ${site.key} runs on ${primary.host}; --instances numbers the instances on this host.`);
  }
  const port = requireInstancePort(primary, "systemd");
  return Array.from({ length: count }, (_, index) => {
    const instancePort = port + index * PHIS_SITE_INSTANCE_PORT_STEP;
    if (instancePort > 65535) {
      throw new Error(`Instance ${index + 1} of Site ${site.key} would listen on ${instancePort}, past 65535.`);
    }
    return { number: index + 1, host: primary.host, port: instancePort, path: `${primary.path.replace(/\/+$/, "")}@${index + 1}` };
  });
}

/**
 * The directory under `/run` that systemd gives a Site's instance (`RuntimeDirectory=`), where
 * `phis site drain` leaves the file the Site's readiness reads. systemd removes it when the instance
 * stops, so a restart is never drained.
 *
 * Instance n's is `phis-site-<key>@<n>`, as its unit is `phis-site-<key>@<n>`. A site key holds letters,
 * digits and `-` but never `@`, so the name cannot be another Site's: with `-<n>`, instance 2 of `shop`
 * and the single unit of a Site keyed `shop-2` shared `/run/phis-site-shop-2`.
 */
export function resolveSiteRuntimeDirectoryName(siteKey: string, instance?: number) {
  return instance === undefined ? `phis-site-${siteKey}` : `phis-site-${siteKey}@${instance}`;
}

/** The account a Site's unit runs as where `sites.overrides.<key>.user` names none, as before 0.15. */
export const PHIS_SITE_DEFAULT_USER = "phis";

/**
 * A Linux account or group name as `useradd` and `groupadd` take it on Debian and Ubuntu by default: a
 * lower-case letter or `_` first, then lower-case letters, digits, `_` and `-`, 32 at most. Nothing a unit
 * file would read as something else.
 */
const LINUX_ACCOUNT_NAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/u;

export type SiteServiceAccount = { user: string; group: string | null };

function readSiteAccountName(value: unknown, setting: string) {
  if (typeof value !== "string" || !LINUX_ACCOUNT_NAME_PATTERN.test(value)) {
    throw new Error(
      `${setting} must be a Linux account name (a lower-case letter or _, then lower-case letters, digits, _ or -; `
        + `at most 32), not ${JSON.stringify(value)}.`,
    );
  }
  if (value === "root") {
    throw new Error(`${setting} must not be root: a Site runs as an account of its own, or as phis.`);
  }
  return value;
}

/**
 * Whom a Site's unit runs as: `sites.overrides.<key>.user` and `.group`, read strictly -- a value that is no
 * account name, or `root`, is an error, not the default. Without them the unit runs as `phis` with that
 * account's own group, which is how every Site ran before 0.15 (documented, not a fallback).
 */
export function resolveSiteServiceAccount(
  site: Pick<SiteDeploymentRecord, "key">,
  settings?: SiteDeploymentSettings,
): SiteServiceAccount {
  const override = resolveSiteOverride(site as SiteDeploymentRecord, settings);
  const prefix = `sites.overrides.${site.key}`;
  return {
    user: override?.user === undefined ? PHIS_SITE_DEFAULT_USER : readSiteAccountName(override.user, `${prefix}.user`),
    group: override?.group === undefined ? null : readSiteAccountName(override.group, `${prefix}.group`),
  };
}

function isSameOrInside(candidate: string, directory: string) {
  const relative = posixRelative(directory, candidate);
  return relative === "" || (!relative.startsWith("..") && !relative.startsWith("/"));
}

/** `path.posix.relative` without importing `node:path`: this module also reaches the operator's browser. */
function posixRelative(from: string, to: string) {
  const split = (value: string) => value.split("/").filter((segment) => segment && segment !== ".");
  const fromParts = split(from);
  const toParts = split(to);
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common += 1;
  return [...fromParts.slice(common).map(() => ".."), ...toParts.slice(common)].join("/");
}

/**
 * What a Site's unit hides from the Site's process (`InaccessiblePaths=`): the Core stage's root -- its
 * configuration with the database passwords and the operator's token, the Add-ons, the secrets -- and every
 * Local media root, the configured one (`media.local.rootDir`) and those Storage Profiles name. The Site
 * reads none of them: it asks the Core over HTTP, its key comes as the unit's credential, and it reads only
 * `config/site-runtime.json`, `release.json` and `.next/BUILD_ID` in its release and its runtime directory.
 *
 * A path that holds the Site's source, an instance or its static pool is refused rather than left out: the
 * Site could not start under it, and leaving it open is not the answer either.
 */
/** The Core's directories a Site's unit hides: the stage root, and the Local media roots. */
export type SiteUnitCoreDirectories = {
  stageRoot: string;
  mediaRoots: readonly (string | null | undefined)[];
};

export function resolveSiteUnitInaccessiblePaths(input: {
  site: Pick<SiteDeploymentRecord, "key">;
  settings?: SiteDeploymentSettings;
} & SiteUnitCoreDirectories) {
  const paths = [input.stageRoot, ...input.mediaRoots]
    .map((value) => value?.trim().replace(/\/+$/u, "") ?? "")
    .filter((value) => value !== "");
  for (const value of paths) {
    if (!value.startsWith("/") || /[\s"'\\]/u.test(value)) {
      throw new Error(`${JSON.stringify(value)} is no absolute path a unit can name in InaccessiblePaths=.`);
    }
  }
  const siteDirectories = [
    resolveSiteSourcePath(input.site, input.settings),
    resolveSiteStaticPool(input.site, input.settings),
    ...resolveSiteLocalInstancePaths(input.site, input.settings),
  ];
  for (const value of paths) {
    const inside = siteDirectories.find((directory) => isSameOrInside(directory, value));
    if (inside) {
      throw new Error(
        `Site ${input.site.key}'s ${inside} lies in ${value}, which its unit hides from the Site: move the Site's `
          + "directories out of the Core's (sites.sourcePathRoot, sites.instancePathRoot, sites.staticPoolPathRoot).",
      );
    }
  }
  return [...new Set(paths)].sort();
}

/** Where a Site's static pool lies (site-static-pool.mts): `<sites.staticPoolPathRoot>/<key>`, else in its source. */
export function resolveSiteStaticPool(site: Pick<SiteDeploymentRecord, "key">, settings?: SiteDeploymentSettings) {
  const root = settings?.staticPoolPathRoot?.trim();
  if (root) return `${normalizePathRoot(root, root)}/${site.key}`;
  return `${resolveSiteSourcePath(site, settings).replace(/\/+$/, "")}/${PHIS_SITE_STATIC_POOL_DIRECTORY}`;
}

/** `sites.staticPoolReleases`, read strictly: a value of another type or out of bounds is an error, not the default. */
export function resolveSiteStaticPoolReleases(settings?: SiteDeploymentSettings) {
  const value: unknown = settings?.staticPoolReleases;
  if (value === undefined) return PHIS_STATIC_POOL_RELEASES_DEFAULT;
  if (typeof value !== "number" || !Number.isInteger(value)
    || value < PHIS_STATIC_POOL_RELEASES_MIN || value > PHIS_STATIC_POOL_RELEASES_MAX) {
    throw new Error(
      `sites.staticPoolReleases must be an integer from ${PHIS_STATIC_POOL_RELEASES_MIN} to ${PHIS_STATIC_POOL_RELEASES_MAX}, `
        + `not ${JSON.stringify(value)}.`,
    );
  }
  return value;
}

/** What the web server proxies to: the numbered instances with `--instances`, else every configured one. */
function resolveProxyTargets(site: SiteDeploymentRecord, settings?: SiteDeploymentSettings, options?: SiteRenderOptions) {
  return options?.instances === undefined
    ? resolveSiteInstances(site, settings)
    : resolveSiteLocalInstances(site, settings, options.instances);
}

function requireInstancePort(instance: SiteLocation, target: SiteConfigTarget) {
  if (!instance.port) {
    throw new Error(`No port configured for ${target} target on ${instance.host}:${instance.path}.`);
  }

  return instance.port;
}

/** An nginx name for this Site: variable names allow letters, digits and `_` only. */
function nginxName(site: SiteDeploymentRecord) {
  return `phis_site_${site.key.replace(/[^a-z0-9_]/gi, "_")}`;
}

/**
 * The headers every proxied request carries.
 *
 * `Connection` comes from the `map` the snippet opens with: empty for an ordinary request, so the pooled
 * upstream connection stays open, and `upgrade` only when the browser asked for one. A constant
 * `Connection "upgrade"` would close every pooled connection after one request.
 *
 * `$http_host` rather than `$host`: on a port other than 80 or 443 `$host` drops the port the browser's
 * `Referer` keeps, and the Site's form relay compares the two and refuses every submit.
 */
function buildProxyHeaderLines(connectionVariable: string, extraHeaders: string[] = []) {
  return [
    "proxy_http_version 1.1;",
    "proxy_set_header Host $http_host;",
    "proxy_set_header Upgrade $http_upgrade;",
    `proxy_set_header Connection $${connectionVariable};`,
    "proxy_set_header X-Real-IP $remote_addr;",
    "proxy_set_header X-Forwarded-Host $http_host;",
    "proxy_set_header X-Forwarded-Proto $scheme;",
    "proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    // The Site answers uncompressed, and nginx compresses: Brotli where it can, which Next cannot.
    'proxy_set_header Accept-Encoding "";',
    ...extraHeaders,
  ]
    .map((line) => `    ${line}`)
    .join("\n");
}

/**
 * What a web server compresses as it answers: the Site's pages, its RSC payloads (`text/x-component`)
 * and JSON. `text/html` is nginx's default and listed again only where the server does not imply it.
 */
const COMPRESSED_TYPES = [
  "text/plain",
  "text/css",
  "text/javascript",
  "text/x-component",
  "application/javascript",
  "application/json",
  "application/manifest+json",
  "application/xml",
  "image/svg+xml",
];

/**
 * Why the web server answers the Site's readiness (`PHIS_SITE_READY_PATH`) only to this host, said once
 * for all three templates. The route names the instance and the release it runs, and says when it is
 * drained; nobody outside needs that. Whatever takes decisions on it asks the instance itself, never the
 * public name: Apache's `mod_proxy_hcheck` and Caddy's `health_uri` probe each backend on its own port,
 * a rollout script asks `127.0.0.1:<port>`, and nginx does not probe at all. A load balancer in front of
 * several hosts that has to probe through this web server is let in by adding its address beside the
 * loopback ones.
 */
const READY_ROUTE_NOTE = [
  "The Site's readiness names its instance and release: answered to this host only, as the balancers probe",
  "each instance directly. A load balancer that probes through this server: add its address here.",
];

/** Next's own `Cache-Control` for its hashed build files, which the web server now sends in its place. */
const STATIC_CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * Where the web server reads `/_next/static/` from: the Site's static pool (`src/lib/site-static-pool.mts`),
 * which `phis update` fills with every release's `.next/static` -- the `.br` and `.gz` copies beside each
 * file included -- and keeps for the newest `sites.staticPoolReleases` releases and every release an
 * instance runs. So instances on different releases can stand behind one web server: a page from either
 * names files that are there. Only a Site with an instance on this host builds here, so a Site whose
 * instances all run elsewhere proxies these requests like any other.
 *
 * The one place the templates decide this. The pool's tree is the one an asset prefix addresses
 * (`<prefix>/_next/static/...`); once a Site's build sets `assetPrefix` to a CDN in front of that tree
 * (several hosts, Owner 15.12.), the browser no longer asks this web server, and this answers `null`.
 */
type SiteStaticSource = { kind: "pool"; directory: string };

function resolveStaticSource(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
  options?: SiteRenderOptions,
): SiteStaticSource | null {
  if (!resolveProxyTargets(site, settings, options).some((target) => isLocalHost(target.host))) return null;
  return { kind: "pool", directory: `${resolveSiteStaticPool(site, settings)}/_next/static` };
}

/**
 * nginx's live compression, at server level. gzip is built in; Brotli needs the module (Debian and Ubuntu:
 * `libnginx-mod-http-brotli-filter` and `-static`), and its directives are an error without it -- so they
 * live in a snippet the operator writes once the module is installed. The include names it as a pattern
 * (`[.]`), which nginx skips when nothing matches instead of refusing to start.
 */
function renderNginxCompression(staticServed: boolean) {
  return `  # Compression. The proxied requests below do not pass the browser's Accept-Encoding on, so the Site
  # answers uncompressed and nginx compresses here${staticServed ? "; Next's build files are compressed on disk" : ""}.
  gzip on;
  gzip_vary on;
  gzip_proxied any;
  gzip_comp_level 5;
  gzip_min_length 1024;
  gzip_types ${COMPRESSED_TYPES.join(" ")};
  # Brotli, where the module is installed: see the top of this file. Without the snippet this line does nothing.
  include ${NGINX_BROTLI_SNIPPET.replace(/\.conf$/, "[.]conf")};
`;
}

const NGINX_BROTLI_SNIPPET = "/etc/nginx/snippets/phis-brotli.conf";

function renderNginxBrotliNote() {
  return `# Brotli needs nginx's Brotli module (Debian, Ubuntu: apt install libnginx-mod-http-brotli-filter
# libnginx-mod-http-brotli-static). Once it is installed, write this snippet, shared by every Site, to
# ${NGINX_BROTLI_SNIPPET}
#
#   brotli on;
#   brotli_comp_level 5;
#   brotli_types ${COMPRESSED_TYPES.join(" ")};
#   brotli_static on;
#
# and reload nginx. Without the module, leave the snippet out: the server block below includes it only
# where it exists, and serves gzip alone.
`;
}

/**
 * nginx: `/_next/static/` from disk. The names carry a content hash, so the files are cached for good,
 * and `gzip_static` (with `brotli_static` from the snippet) sends the `.br`/`.gz` beside each one.
 */
function renderNginxStaticLocation(staticRoot: string) {
  return `
  # Next's build files, from the Site's static pool: the files of the last releases side by side, with the
  # compressed copies \`phis update\` wrote, so instances on different releases can share this server.
  # \`phis update\` fills it; \`phis site static sync\` fills it from the releases the instances run.
  # add_header here replaces any of the server block's: repeat a server-wide one
  # (Strict-Transport-Security) in this location.
  location ^~ /_next/static/ {
    alias ${staticRoot}/;
    gzip_static on;
    add_header Cache-Control "${STATIC_CACHE_CONTROL}";
  }
`;
}

/**
 * The unit for a Site runtime, bound to the loopback interface.
 *
 * The nginx profile beside this one is what the outside is meant to reach, and it proxies to
 * `127.0.0.1`. Without `HOSTNAME` -- the variable the standalone server reads, not `HOST` -- Next binds
 * `0.0.0.0` and the runtime answers the network directly as
 * well -- on that path a caller sets `X-Real-IP` and `X-Forwarded-For` itself, so the address every
 * rate limit and audit record is keyed on becomes whatever it says. Binding to loopback is what makes
 * the proxy's headers worth reading.
 *
 * The container profile is deliberately not the same: there, `0.0.0.0` is the interface the sibling
 * container reaches, and the boundary is `expose` rather than the bind address.
 *
 * One unit per configured instance, chosen by `instanceIndex`, each on its own port and path; or, with
 * `instances`, one template unit for n numbered instances on this host (`buildSystemdTemplateUnit`).
 *
 * Stopping is graceful: on SIGTERM Next closes its listener and finishes the requests it has, then exits
 * with 143, which is a clean stop here; `TimeoutStopSec` bounds it. There is no `ExecStop`: a Site
 * instance is taken out of rotation with `phis site drain`, which its readiness (`/api/site/ready`)
 * reports, before it stops. The drain file lies in the unit's `RuntimeDirectory`, which systemd removes
 * when the instance stops, so the next start is ready again.
 */
export function buildSystemdUnit(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
  options?: SiteRenderOptions,
) {
  if (options?.instances !== undefined) {
    if (options.instanceIndex !== undefined) {
      throw new Error("--instance picks one configured instance and --instances numbers them; give one of them.");
    }
    return buildSystemdTemplateUnit(site, settings, options.instances, options);
  }
  const instances = resolveSiteInstances(site, settings);
  const instance = options?.instanceIndex === undefined
    ? resolvePrimaryInstance(site, settings)
    : instances[options.instanceIndex];
  if (!instance) {
    throw new Error(
      `Site ${site.key} has ${instances.length} instance(s); --instance takes 0 to ${instances.length - 1}.`,
    );
  }
  const port = requireInstancePort(instance, "systemd");
  // The drain file of the primary instance's unit; a unit picked by --instance has none, as two of them may share a host.
  const runtimeDirectory = options?.instanceIndex === undefined
    ? `# phis site drain --key ${site.key} leaves its file here; it goes when the instance stops.
RuntimeDirectory=${resolveSiteRuntimeDirectoryName(site.key)}
`
    : "";
  return `[Unit]
Description=${site.name} site runtime (${instance.host}:${port})
After=network.target

[Service]
${renderSystemdAccountLines(site, settings)}WorkingDirectory=${instance.path}
Environment=NODE_ENV=production
Environment=HOSTNAME=127.0.0.1
Environment=PORT=${port}
${renderSystemdServiceCommon(site, settings, options)}${runtimeDirectory}ExecStart=/usr/bin/node server.js
${renderSystemdStopLines()}
[Install]
WantedBy=multi-user.target`;
}

/**
 * `User=` and `Group=`: the Site's own account where `sites.overrides.<key>.user` names one, else `phis`;
 * `Group=` only where `.group` is set, so the account's own group applies otherwise.
 */
function renderSystemdAccountLines(site: SiteDeploymentRecord, settings?: SiteDeploymentSettings) {
  const account = resolveSiteServiceAccount(site, settings);
  return `User=${account.user}\n${account.group ? `Group=${account.group}\n` : ""}`;
}

/**
 * The Site's process gains no privileges (`NoNewPrivileges`), has a /tmp of its own (`PrivateTmp`) and sees
 * none of the Core's directories (`InaccessiblePaths`, `resolveSiteUnitInaccessiblePaths`); each prefixed
 * with `-`, so a media root not made yet does not stop the Site from starting. systemd reads the credential
 * before it applies them.
 */
function renderSystemdHardeningLines(options: SiteRenderOptions | undefined) {
  if (!options?.inaccessiblePaths) {
    throw new Error("A Site's unit names the Core's directories it hides from the Site (inaccessiblePaths).");
  }
  return `# The Site gains no privileges, has its own /tmp and sees none of the Core's directories.
NoNewPrivileges=yes
PrivateTmp=yes
${options.inaccessiblePaths.map((value) => `InaccessiblePaths=-${value}`).join("\n")}${options.inaccessiblePaths.length ? "\n" : ""}`;
}

function renderSystemdServiceCommon(site: SiteDeploymentRecord, settings: SiteDeploymentSettings | undefined, options: SiteRenderOptions | undefined) {
  const credentialFile = `${resolveSiteSource(site, settings).path.replace(/\/+$/, "")}/${PHIS_SITE_CREDENTIAL_FILE}`;
  return `# The Site's transport key (phis site credential), read by the Site from $CREDENTIALS_DIRECTORY/${PHIS_SITE_CREDENTIAL_NAME}.
LoadCredential=${PHIS_SITE_CREDENTIAL_NAME}:${credentialFile}
${renderSystemdHardeningLines(options)}# Rendered Public pages are kept in this process's memory, 128 MB unless set here. Every instance holds
# its own, so size the host for all of them.
#Environment=PHIS_RENDER_CACHE_MB=128
`;
}

function renderSystemdStopLines() {
  return `# On SIGTERM Next stops accepting, finishes the requests it has and exits with 143.
SuccessExitStatus=143
TimeoutStopSec=${SITE_STOP_TIMEOUT_SECONDS}
Restart=always
`;
}

/**
 * One template unit, `phis-site-<key>@.service`, for the Site's n numbered instances on this host
 * (`resolveSiteLocalInstances`): `systemctl enable --now phis-site-<key>@1 phis-site-<key>@2`.
 *
 * The instance number picks the port from the list in the unit itself -- systemd resolves `%i` when it
 * reads the unit, and the variable it names when it starts the process -- so one file holds the whole
 * mapping, and a number that is not listed refuses to start rather than fall back to Next's port 3000.
 * Each instance runs from its own link, `<instance path>@<n>`, and has its own runtime directory for
 * `phis site drain --instance <n>`.
 */
function buildSystemdTemplateUnit(
  site: SiteDeploymentRecord,
  settings: SiteDeploymentSettings | undefined,
  count: number,
  options: SiteRenderOptions,
) {
  const instances = resolveSiteLocalInstances(site, settings, count);
  const primaryPath = instances[0]!.path.replace(/@1$/u, "");
  const ports = instances.map((instance) => `PHIS_SITE_PORT_${instance.number}=${instance.port}`).join(" ");
  return `# /etc/systemd/system/phis-site-${site.key}@.service -- instances ${instances.map((instance) => instance.number).join(", ")}:
#   systemctl enable --now ${instances.map((instance) => `phis-site-${site.key}@${instance.number}`).join(" ")}
# Instance n runs the release ${primaryPath}@<n> links to.
[Unit]
Description=${site.name} site runtime, instance %i
After=network.target

[Service]
${renderSystemdAccountLines(site, settings)}WorkingDirectory=${primaryPath}@%i
Environment=NODE_ENV=production
Environment=HOSTNAME=127.0.0.1
# Instance number to port. A number not listed here does not start.
Environment=${ports}
Environment=PHIS_SITE_INSTANCE=%i
${renderSystemdServiceCommon(site, settings, options)}# phis site drain --key ${site.key} --instance <n> leaves its file here; it goes when the instance stops.
RuntimeDirectory=${resolveSiteRuntimeDirectoryName(site.key)}@%i
ExecStartPre=/usr/bin/test -n "\${PHIS_SITE_PORT_%i}"
ExecStart=/usr/bin/env PORT=\${PHIS_SITE_PORT_%i} /usr/bin/node server.js
${renderSystemdStopLines()}
[Install]
WantedBy=multi-user.target`;
}

export function buildDockerCompose(site: SiteDeploymentRecord, settings?: SiteDeploymentSettings) {
  const instance = resolvePrimaryInstance(site, settings);
  const port = requireInstancePort(instance, "docker-compose");
  return `services:
  ${site.key}:
    image: ghcr.io/your-org/${site.key}:latest
    restart: always
    environment:
      NODE_ENV: production
      PORT: ${port}
      PHIS_SITE_KEY: ${site.key}
    expose:
      - "${port}"`;
}

/**
 * The nginx configuration for a Site: one pool over every instance, and the server block in front of it.
 *
 * The pool keeps connections to the instances open (`keepalive`), and its idle timeout sits below Node's
 * keep-alive timeout of 5 seconds. The other way round nginx sends a request down a connection Node has
 * just closed; a `GET` is retried on the next instance, a `POST` -- a form, a login, a publish -- fails
 * with 502. The phis-host README ("Web server in front of several instances") has the measurements.
 *
 * `map` and `upstream` are valid only in nginx's `http` context, so the output is one file included
 * there, which is what Debian's `sites-enabled/*` is. Their names carry the Site key, so the files of
 * several Sites can be included side by side.
 *
 * nginx compresses what it proxies (gzip, and Brotli where its module is installed) and sends
 * `/_next/static/` from the Site's static pool with the copies `phis update` compressed. A development
 * server (`useSource`) builds no release, so there everything is proxied.
 *
 * nginx without NGINX Plus does not probe `/api/site/ready`. It takes an instance out of rotation by its
 * failures alone (`max_fails`, `fail_timeout`): a stopping instance closes its listener, a refused
 * connection sends the request -- a POST as well, since nothing was sent -- to the next instance, and the
 * one that refused rests for `fail_timeout`. docs/CLI.md ("Several instances of a Site on one host").
 */
export function buildNginxConfig(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
  options?: SiteRenderOptions,
) {
  const source =
    options?.useSource && hasSiteSourceOverride(site, settings)
      ? resolveSiteSource(site, settings)
      : null;
  const targets = source ? [source] : resolveProxyTargets(site, settings, options);
  const servers = targets.map((target) => {
    const port = requireInstancePort(target, "nginx");
    return `${isLocalHost(target.host) ? "127.0.0.1" : target.host}:${port}`;
  });
  const name = nginxName(site);
  const connection = `${name}_connection`;
  const hmrLocation = source
    ? `
  location = /_next/webpack-hmr {
    proxy_pass http://${name};
${buildProxyHeaderLines(connection, [`proxy_set_header Origin http://${servers[0]};`])}
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
  }
`
    : "";

  const staticRoot = source ? null : resolveStaticSource(site, settings, options)?.directory ?? null;
  const location = `${staticRoot ? renderNginxStaticLocation(staticRoot) : ""}
${READY_ROUTE_NOTE.map((line) => `  # ${line}`).join("\n")}
  location = ${PHIS_SITE_READY_PATH} {
    allow 127.0.0.1;
    allow ::1;
    deny all;
    proxy_pass http://${name};
${buildProxyHeaderLines(connection)}
  }

  location / {
    proxy_pass http://${name};
${buildProxyHeaderLines(connection)}
  }`;
  const serverBlocks = options?.tls
    ? `server {
  listen 80;
  server_name ${site.hostname};

${renderNginxAcmeChallenge(siteCertbotCommand(site))}

${renderNginxHttpsRedirect()}
}

server {
${renderNginxSslLines(site.hostname)}
  client_max_body_size ${DEFAULT_NGINX_CLIENT_MAX_BODY_SIZE};

${renderNginxCompression(staticRoot !== null)}${hmrLocation}${location}
}`
    : `server {
  listen 80;
  server_name ${site.hostname};
  client_max_body_size ${DEFAULT_NGINX_CLIENT_MAX_BODY_SIZE};

${renderNginxCompression(staticRoot !== null)}${hmrLocation}${location}
}`;

  return `# Include in nginx's http context (on Debian: /etc/nginx/sites-available/, linked from sites-enabled/).
#
${renderNginxBrotliNote()}
map $http_upgrade $${connection} {
  default upgrade;
  ""      "";
}

upstream ${name} {
  # An instance that refuses or fails a connection rests for fail_timeout; nginx tries the next one.
${servers.map((server) => `  server ${server} max_fails=1 fail_timeout=10s;`).join("\n")}
  keepalive 64;
  # Below Node's keep-alive timeout of 5 s; otherwise a POST can land on a connection Node closed and fail with 502.
  keepalive_timeout 4s;
}

${serverBlocks}`;
}

/**
 * Apache: the Site's part of a virtual host. Live compression by output filter -- Brotli first where
 * `mod_brotli` is loaded, gzip (`mod_deflate`) for a browser without it -- on answers the Site sends
 * uncompressed, because the browser's `Accept-Encoding` is not passed on. `/_next/static/` is served from
 * the release on disk: a rewrite picks the `.br` or `.gz` copy `phis update` wrote, `AddEncoding` labels
 * it and the type comes from the original's extension, with `.br`/`.gz` taken out of the type mapping
 * (Debian's `mime.conf` types `.gz` as `application/x-gzip`).
 */
function renderApacheSiteBody(site: SiteDeploymentRecord, targets: readonly string[], staticRoot: string | null) {
  const types = ["text/html", ...COMPRESSED_TYPES].join(" ");
  const staticBlock = staticRoot
    ? `
  # Next's build files, from the Site's static pool: the files of the last releases side by side, with the
  # compressed copies \`phis update\` wrote, so instances on different releases can share this host.
  ProxyPass /_next/static/ !
  Alias /_next/static/ ${staticRoot}/
  <Directory ${staticRoot}>
    Require all granted
    Options FollowSymLinks
    AllowOverride None
    RemoveType .br .gz
    AddEncoding br .br
    AddEncoding gzip .gz
    Header set Cache-Control "${STATIC_CACHE_CONTROL}"
    Header merge Vary Accept-Encoding
    RewriteEngine On
    RewriteBase /_next/static/
    # A copy is sent as it is, never compressed a second time.
    RewriteRule \\.(br|gz)$ - [E=no-gzip:1,E=no-brotli:1,L]
    RewriteCond %{HTTP:Accept-Encoding} \\bbr\\b
    RewriteCond %{REQUEST_FILENAME}.br -s
    RewriteRule ^(.+)$ $1.br [L]
    RewriteCond %{HTTP:Accept-Encoding} \\bgzip\\b
    RewriteCond %{REQUEST_FILENAME}.gz -s
    RewriteRule ^(.+)$ $1.gz [L]
  </Directory>
`
    : "";
  return `  # Compression: Brotli where mod_brotli is loaded, else gzip. The Site answers uncompressed, because the
  # browser's Accept-Encoding is not passed on -- except to /_next/static/, whose rewrite reads it.
  <IfModule mod_brotli.c>
    AddOutputFilterByType BROTLI_COMPRESS;DEFLATE ${types}
  </IfModule>
  <IfModule !mod_brotli.c>
    <IfModule mod_deflate.c>
      AddOutputFilterByType DEFLATE ${types}
    </IfModule>
  </IfModule>
  RequestHeader unset Accept-Encoding "expr=%{REQUEST_URI} !~ m#^/_next/static/#"
${staticBlock}
${READY_ROUTE_NOTE.map((line) => `  # ${line}`).join("\n")}
  <Location "${PHIS_SITE_READY_PATH}">
    Require local
  </Location>

  ProxyPreserveHost On
${renderApacheProxy(site, targets)}`;
}

/**
 * One instance: `ProxyPass` to it. Several: a balancer over them, each member probed on the Site's
 * readiness by `mod_proxy_hcheck` -- a drained or starting instance answers 503 there and gets no new
 * requests until it answers 200 again. `ttl=4` closes idle backend connections below Node's keep-alive
 * timeout of 5 s, as nginx's `keepalive_timeout 4s` (phis-host README).
 */
function renderApacheProxy(site: SiteDeploymentRecord, targets: readonly string[]) {
  if (targets.length === 1) {
    return `  ProxyPass / http://${targets[0]}/ ttl=4
  ProxyPassReverse / http://${targets[0]}/`;
  }
  const balancer = `balancer://${nginxName(site)}`;
  const members = targets.map((target) =>
    `    BalancerMember http://${target} ttl=4 hcmethod=GET hcuri=${PHIS_SITE_READY_PATH} hcinterval=5 hcpasses=1 hcfails=1`);
  return `  # Every instance, probed on ${PHIS_SITE_READY_PATH} every 5 s: 503 (drained, starting) takes it out.
  <Proxy "${balancer}">
${members.join("\n")}
    ProxySet lbmethod=byrequests
  </Proxy>
  ProxyPass / ${balancer}/
  ProxyPassReverse / ${balancer}/`;
}

function apacheModulesNote(targets: readonly string[]) {
  const balancer = targets.length > 1 ? " proxy_balancer lbmethod_byrequests proxy_hcheck" : "";
  return `# Enable these modules first: a2enmod proxy proxy_http${balancer} headers rewrite deflate (and brotli, for Brotli).`;
}

/**
 * The Apache virtual host for a Site, proxying to its primary instance, or with `instances` to a balancer
 * over the numbered instances on this host.
 *
 * With `tls`, port 80 answers only certbot's challenge and redirects the rest, and 443 tells the runtime
 * the request came in encrypted (`X-Forwarded-Proto`, which needs `headers` and `ssl` as `phis proxy tls`
 * enables them).
 */
export function buildApacheConfig(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
  options?: SiteRenderOptions,
) {
  const targets = (options?.instances === undefined
    ? [resolvePrimaryInstance(site, settings)]
    : resolveSiteLocalInstances(site, settings, options.instances))
    .map((target) => `${isLocalHost(target.host) ? "127.0.0.1" : target.host}:${requireInstancePort(target, "apache")}`);
  const body = renderApacheSiteBody(site, targets, resolveStaticSource(site, settings, options)?.directory ?? null);
  const modules = apacheModulesNote(targets);
  if (options?.tls) {
    return `${modules}

<VirtualHost *:80>
  ServerName ${site.hostname}

${renderApacheAcmeChallenge(siteCertbotCommand(site))}

${renderApacheHttpsRedirect(site.hostname)}
</VirtualHost>

<VirtualHost *:443>
  ServerName ${site.hostname}

${renderApacheSslLines(site.hostname)}

${body}
  RequestHeader set X-Forwarded-Proto "https"
</VirtualHost>`;
  }
  return `${modules}

<VirtualHost *:80>
  ServerName ${site.hostname}

${body}
</VirtualHost>`;
}

/**
 * The Caddyfile site block for a Site: every instance, balanced in turn, as the nginx pool does, probed on
 * the Site's readiness when there are several, and `/_next/static/` from the Site's static pool when an
 * instance is on this host.
 *
 * - `file_server { precompressed br gzip }` sends the `.br` or `.gz` copy `phis update` wrote beside each
 *   file, and sets `Vary` itself.
 * - `encode zstd gzip` compresses the rest live, on answers the Site sends uncompressed because the
 *   browser's `Accept-Encoding` is not passed on (renderCaddySiteBlock).
 *
 * With `tls` the address is the host name alone, and Caddy obtains the certificate, renews it and
 * redirects port 80 itself; without it, `http://<host>` serves plain HTTP.
 */
export function buildCaddyConfig(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
  options?: SiteRenderOptions,
) {
  const upstreams = resolveProxyTargets(site, settings, options).map((target) => {
    const port = requireInstancePort(target, "caddy");
    return `${isLocalHost(target.host) ? "127.0.0.1" : target.host}:${port}`;
  });
  const block = renderCaddySiteBlock({
    host: site.hostname,
    tls: options?.tls === true,
    upstreams,
    maxBodySize: DEFAULT_CADDY_MAX_BODY_SIZE,
    compress: true,
    staticRoot: resolveStaticSource(site, settings, options)?.directory ?? null,
    staticCacheControl: STATIC_CACHE_CONTROL,
    // Caddy probes each instance itself and leaves out one that answers 503 (drained, starting).
    healthUri: upstreams.length > 1 ? PHIS_SITE_READY_PATH : null,
    // A request whose instance refuses the connection (stopping, restarting) goes to the next one for up to 5 s.
    tryDuration: "5s",
    localOnly: { path: PHIS_SITE_READY_PATH, note: READY_ROUTE_NOTE },
  });
  return `# A Caddyfile site block: a file of its own in Caddyfile.d beside the one phis proxy writes, which the
# main Caddyfile imports (/etc/caddy on Debian, %ProgramData%/phis/caddy on Windows).
${block}`;
}

export function buildCustomRuntimeNote(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
) {
  const summary = buildRuntimeSummary(site, settings);
  const instanceLines =
    summary.config.instances.length > 0
      ? summary.config.instances.map(
          (instance, index) =>
            `instance[${index}]: ${instance.host}:${instance.port ?? "-"}${instance.path}`,
        )
      : ["instance[0]: -"];
  const sourceLine = summary.config.source
    ? [`source: ${summary.config.source.host}:${summary.config.source.port ?? "-"}${summary.config.source.path}`]
    : [];

  return [
    `key: ${summary.db.key}`,
    `name: ${summary.db.name}`,
    `hostname: ${summary.db.hostname}`,
    `enabled: ${summary.db.enabled ? "true" : "false"}`,
    `publicBaseUrl: ${summary.db.publicBaseUrl ?? "-"}`,
    `supportEmail: ${summary.db.supportEmail ?? "-"}`,
    `sourceLocale: ${summary.config.sourceLocale ?? "-"}`,
    `defaultLocale: ${summary.db.defaultLocale ?? "-"}`,
    `availableLocales: ${summary.db.availableLocales.join(", ") || "-"}`,
    `mailFrom: ${summary.db.mailFrom ?? "-"}`,
    `contactRecipient: ${summary.db.contactRecipient ?? "-"}`,
    ...sourceLine,
    ...instanceLines,
  ].join("\n");
}

export function buildRuntimeSummary(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
): SiteRuntimeSummary {
  const availableLocales = (site.availableLocales ?? []).map((entry) =>
    typeof entry === "string" ? entry : entry.code,
  );

  return {
    db: {
      key: site.key,
      name: site.name,
      hostname: site.hostname,
      enabled: site.enabled !== false,
      publicBaseUrl: site.publicBaseUrl ?? null,
      supportEmail: site.supportEmail ?? null,
      defaultLocale: site.defaultLocale ?? null,
      availableLocales,
      mailFrom: site.mailFrom ?? null,
      contactRecipient: site.contactRecipient ?? null,
    },
    config: {
      sourceLocale: site.sourceLocale ?? null,
      ...(hasSiteSourceOverride(site, settings)
        ? { source: resolveSiteSource(site, settings) }
        : {}),
      instances: resolveSiteInstances(site, settings),
    },
  };
}

export function renderSiteConfig(
  target: SiteConfigTarget,
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
  options?: SiteRenderOptions,
) {
  switch (target) {
    case "nginx":
      return buildNginxConfig(site, settings, options);
    case "apache":
      return buildApacheConfig(site, settings, options);
    case "caddy":
      return buildCaddyConfig(site, settings, options);
    case "systemd":
      return buildSystemdUnit(site, settings, options);
    case "docker-compose":
      return buildDockerCompose(site, settings);
    case "runtime":
      return buildCustomRuntimeNote(site, settings);
    default:
      return "";
  }
}
