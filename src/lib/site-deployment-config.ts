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
};

export type SiteDeploymentSettings = {
  sourcePathRoot?: string;
  instancePathRoot?: string;
  basePort?: number;
  overrides?: Record<string, SiteDeploymentOverride>;
};

export type SiteRenderOptions = {
  useSource?: boolean;
  /** Which instance a systemd unit is for, as `phis site config runtime` numbers them. */
  instanceIndex?: number;
  /**
   * nginx and Apache: serve the Site on 443 and redirect port 80 there, the way `phis proxy tls` serves
   * the server. Set when the stage's proxy record says `tls: true`, so a Site behind that web server
   * matches it. Caddy: the site address is the bare host name, which Caddy serves over HTTPS with a
   * certificate it obtains itself; without it the address is `http://<host>`.
   */
  tls?: boolean;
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

export function resolveSiteSource(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
): SiteLocation {
  const override = resolveSiteOverride(site, settings)?.source;
  const path =
    override?.path?.trim() ||
    `${normalizePathRoot(settings?.sourcePathRoot, PHIS_DEFAULT_SITE_SOURCE_ROOT)}/${site.key}`;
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

function buildDefaultInstance(site: SiteDeploymentRecord, settings?: SiteDeploymentSettings): SiteLocation {
  const portBase =
    settings?.basePort && Number.isInteger(settings.basePort) && settings.basePort > 0
      ? settings.basePort
      : DEFAULT_INSTANCE_PORT_BASE;
  return {
    host: DEFAULT_LOCAL_HOST,
    port: portBase + site.id,
    path: `${normalizePathRoot(settings?.instancePathRoot, PHIS_DEFAULT_SITE_INSTANCE_ROOT)}/${site.key}`,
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

export function resolvePrimaryInstance(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
): SiteLocation {
  const instances = resolveSiteInstances(site, settings);
  const localInstance = instances.find((instance) => isLocalHost(instance.host));
  return localInstance ?? instances[0];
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

/** Next's own `Cache-Control` for its hashed build files, which the web server now sends in its place. */
const STATIC_CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * Where the web server reads `/_next/static/` from: the release behind the Site's instance path
 * (`phis update` copies `.next/static` there and writes a `.br` and a `.gz` beside every file worth one;
 * a release whose app Next nested links it to the same place). Only an instance on this host has its
 * files here, so a Site whose instances all run elsewhere proxies these requests like any other.
 *
 * Every instance behind one web server serves the same release: the files on disk are the primary
 * instance's, and a page rendered by an instance on another release names files they do not hold.
 */
function resolveStaticRoot(site: SiteDeploymentRecord, settings?: SiteDeploymentSettings) {
  const instance = resolvePrimaryInstance(site, settings);
  return isLocalHost(instance.host) ? `${instance.path.replace(/\/+$/, "")}/.next/static` : null;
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
  # Next's build files, from the release on disk with the compressed copies \`phis update\` wrote beside
  # them. All instances behind this file must run the same release. add_header here replaces any of the
  # server block's: repeat a server-wide one (Strict-Transport-Security) in this location.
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
 * One unit per instance: a Site with several gets one for each, chosen by `instanceIndex`, each on its own
 * port and path. There is no stop step. `phis instance drain` withdraws the readiness a Core instance
 * reports to the database; a Site reports none, and the proxy stops sending to it when it stops
 * answering.
 */
export function buildSystemdUnit(
  site: SiteDeploymentRecord,
  settings?: SiteDeploymentSettings,
  options?: SiteRenderOptions,
) {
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
  const credentialFile = `${resolveSiteSource(site, settings).path.replace(/\/+$/, "")}/${PHIS_SITE_CREDENTIAL_FILE}`;
  return `[Unit]
Description=${site.name} site runtime (${instance.host}:${port})
After=network.target

[Service]
User=phis
WorkingDirectory=${instance.path}
Environment=NODE_ENV=production
Environment=HOSTNAME=127.0.0.1
Environment=PORT=${port}
# The Site's transport key (phis site credential), read by the Site from $CREDENTIALS_DIRECTORY/${PHIS_SITE_CREDENTIAL_NAME}.
LoadCredential=${PHIS_SITE_CREDENTIAL_NAME}:${credentialFile}
# Rendered Public pages are kept in this process's memory, 128 MB unless set here. Every instance holds
# its own, so size the host for all of them.
#Environment=PHIS_RENDER_CACHE_MB=128
ExecStart=/usr/bin/node server.js
Restart=always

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
 * `/_next/static/` from the release on disk with the copies `phis update` compressed. A development
 * server (`useSource`) builds no release, so there everything is proxied.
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
  const targets = source ? [source] : resolveSiteInstances(site, settings);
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

  const staticRoot = source ? null : resolveStaticRoot(site, settings);
  const location = `${staticRoot ? renderNginxStaticLocation(staticRoot) : ""}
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
${servers.map((server) => `  server ${server};`).join("\n")}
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
function renderApacheSiteBody(port: number, staticRoot: string | null) {
  const types = ["text/html", ...COMPRESSED_TYPES].join(" ");
  const staticBlock = staticRoot
    ? `
  # Next's build files, from the release on disk with the compressed copies \`phis update\` wrote beside
  # them. All instances behind this host must run the same release.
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
  ProxyPreserveHost On
  ProxyPass / http://127.0.0.1:${port}/
  ProxyPassReverse / http://127.0.0.1:${port}/`;
}

const APACHE_MODULES_NOTE = `# Enable these modules first: a2enmod proxy proxy_http headers rewrite deflate (and brotli, for Brotli).`;

/**
 * The Apache virtual host for a Site, proxying to its primary instance.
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
  const instance = resolvePrimaryInstance(site, settings);
  const port = requireInstancePort(instance, "apache");
  const body = renderApacheSiteBody(port, resolveStaticRoot(site, settings));
  if (options?.tls) {
    return `${APACHE_MODULES_NOTE}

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
  return `${APACHE_MODULES_NOTE}

<VirtualHost *:80>
  ServerName ${site.hostname}

${body}
</VirtualHost>`;
}

/**
 * The Caddyfile site block for a Site: every instance, balanced in turn, as the nginx pool does, and
 * `/_next/static/` from the release on disk when the primary instance is on this host.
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
  const upstreams = resolveSiteInstances(site, settings).map((target) => {
    const port = requireInstancePort(target, "caddy");
    return `${isLocalHost(target.host) ? "127.0.0.1" : target.host}:${port}`;
  });
  const block = renderCaddySiteBlock({
    host: site.hostname,
    tls: options?.tls === true,
    upstreams,
    maxBodySize: DEFAULT_CADDY_MAX_BODY_SIZE,
    compress: true,
    staticRoot: resolveStaticRoot(site, settings),
    staticCacheControl: STATIC_CACHE_CONTROL,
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
