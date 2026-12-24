import type { Pool } from "pg";

import { renderApacheAcmeChallenge, renderApacheHttpsRedirect, renderApacheSslLines } from "../lib/proxy-tls-blocks.ts";
import { PHIS_PROXY_CLEARED_HEADERS, PHIS_PUBLIC_PROXY_HEADER } from "../lib/proxy-cleared-headers.ts";
import { formatPhiStageOrigin, obtainPhiCertificate, readPhiStageListen } from "./proxy.mts";
import { NGINX_ACME_WEBROOT, optional, readUpstream, requireSite, writeNginx, type FlagMap } from "./cdn.mts";

/*
 * The API host of a Site: the one name under which the dynamic public endpoints are reachable, kept
 * apart from the CDN's host, which stays a pure, immutable file host. An allowlist of paths is
 * published and everything else answers 404, so the host is never a second front door.
 */

export type PhisApiCommandDeps = { root: string; pool: Pool };

const PHIS_API_HOST_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

/** The loopback origin of the Core on this host, which is what the translation mirror's doors are served by. */
export function readDefaultCoreOrigin(root: string) {
  return formatPhiStageOrigin(readPhiStageListen(root));
}

function readApiHost(flags: FlagMap) {
  const host = (optional(flags, "host") ?? "").toLowerCase();
  if (!host) throw new Error("Missing --host.");
  if (!PHIS_API_HOST_PATTERN.test(host)) throw new Error(`--host "${host}" is not a host name.`);
  return host;
}

/** The headers the Site's doors never pass on (as the nginx file sets them empty); the mirror's doors keep `x-phis-token`. */
const API_STRIPPED_HEADERS = ["Authorization", "x-phis-site-key", "x-phis-token", "x-phis-internal-token", "x-phis-actions-key", "x-phis-user", ...PHIS_PROXY_CLEARED_HEADERS];

/** The server blocks of an API host: an allowlist of paths to the Site and to the Core, a 404 for the rest. */
export function renderPhisApiNginxConfig(input: { site: string; host: string; upstream: string; core: string; tls: boolean }) {
  // The Site's proxy sets the Site key and the token itself; nothing a caller sends under these names
  // may reach it, and a caller's own credentials are no business of a public endpoint.
  const stripped = API_STRIPPED_HEADERS.map((header) => `        proxy_set_header ${header} "";`);
  const forwarded = [
    "        proxy_http_version 1.1;",
    "        proxy_set_header Host $host;",
    "        proxy_set_header X-Real-IP $remote_addr;",
    "        proxy_set_header X-Forwarded-Host $host;",
    "        proxy_set_header X-Forwarded-Proto $scheme;",
    "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "        proxy_connect_timeout 5s;",
  ];
  // The mirror's own credential: a mirror client sends the published read token in x-phis-token, and Core's
  // /api/v1 guard reads it from there, so the two mirror doors pass it (as the cdn host's doors did).
  // These two reach Core itself, so they are marked as its public name: no Site key is taken there.
  const mirrorStripped = [
    ...stripped.filter((line) => !line.includes("x-phis-token")),
    `        proxy_set_header ${PHIS_PUBLIC_PROXY_HEADER} 1;`,
  ];
  const location = (match: string, upstream: string, timeouts: string, strip = stripped) => [
    `    location ${match} {`,
    `        proxy_pass ${upstream};`,
    ...forwarded,
    ...timeouts.split("\n"),
    ...strip,
    "    }",
  ];
  const site = "        proxy_read_timeout 60s;\n        proxy_send_timeout 60s;";
  // A cold translation batch waits on a provider that takes one request at a time.
  const mirror = "        proxy_read_timeout 3600s;\n        proxy_send_timeout 3600s;";
  const doors = [
    ...location("/api/hooks/", input.upstream, site),
    "",
    ...location("/api/addons/", input.upstream, site),
    "",
    ...location("= /api/v1/tr", input.core, mirror, mirrorStripped),
    "",
    ...location("= /api/v1/locales", input.core, mirror, mirrorStripped),
    "",
    "    # Everything else is not published here.",
    "    location / {",
    "        return 404;",
    "    }",
  ];
  const lines = [
    `# The API host of the phis Site ${input.site}, written by phis api nginx. Written whole each time: change the flags, not the file.`,
    "",
    "server {",
    "    listen 80;",
    "    listen [::]:80;",
    `    server_name ${input.host};`,
    "",
    "    location /.well-known/acme-challenge/ {",
    `        root ${NGINX_ACME_WEBROOT};`,
    "    }",
    "",
    ...(input.tls
      ? ["    location / {", "        return 301 https://$host$request_uri;", "    }"]
      : ["    client_max_body_size 1m;", "", ...doors]),
    "}",
  ];
  if (input.tls) {
    lines.push(
      "",
      "server {",
      "    listen 443 ssl;",
      "    listen [::]:443 ssl;",
      `    server_name ${input.host};`,
      "",
      `    ssl_certificate /etc/letsencrypt/live/${input.host}/fullchain.pem;`,
      `    ssl_certificate_key /etc/letsencrypt/live/${input.host}/privkey.pem;`,
      "",
      "    add_header Strict-Transport-Security \"max-age=31536000; includeSubDomains\" always;",
      "    client_max_body_size 1m;",
      "",
      ...doors,
      "}",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The modules the Apache file of an API host needs, in the order `a2enmod` takes them. */
export function requiredPhisApiApacheModules(tls: boolean) {
  return ["proxy", "proxy_http", "headers", "alias", ...(tls ? ["ssl"] : [])];
}

/**
 * The virtual hosts of an API host for Apache: the allowlist of the nginx file -- the Site's two doors and
 * the mirror's two exact paths to Core -- and 404 for everything else, the same headers stripped.
 */
export function renderPhisApiApacheConfig(input: { site: string; host: string; upstream: string; core: string; tls: boolean }) {
  const unset = (headers: readonly string[]) => headers.map((header) => `    RequestHeader unset ${header}`).join("\n");
  const doors = `  ProxyRequests Off
  ProxyPreserveHost On
  LimitRequestBody 1048576
  RequestHeader set X-Real-IP "%{REMOTE_ADDR}s"
  RequestHeader set X-Forwarded-Proto "${input.tls ? "https" : "http"}"
  # mod_proxy_http adds X-Forwarded-For and X-Forwarded-Host itself.
  # It also drops every header a client names in \`Connection:\`, after RequestHeader has set it.
  RequestHeader unset Connection

  ProxyPass /.well-known/acme-challenge/ !
  ProxyPass /api/hooks/ ${input.upstream}/api/hooks/ connectiontimeout=5 timeout=60
  ProxyPass /api/addons/ ${input.upstream}/api/addons/ connectiontimeout=5 timeout=60
  # A cold translation batch waits on a provider that takes one request at a time.
  ProxyPassMatch "^/api/v1/tr$" ${input.core}/api/v1/tr connectiontimeout=5 timeout=3600
  ProxyPassMatch "^/api/v1/locales$" ${input.core}/api/v1/locales connectiontimeout=5 timeout=3600

  # The Site's proxy sets the Site key and the token itself; nothing a caller sends under these names
  # may reach it, and a caller's own credentials are no business of a public endpoint.
  <LocationMatch "^/api/(hooks|addons)/">
${unset(API_STRIPPED_HEADERS)}
  </LocationMatch>
  # The mirror's own credential: a mirror client sends the published read token in x-phis-token.
  <LocationMatch "^/api/v1/(tr|locales)$">
${unset(API_STRIPPED_HEADERS.filter((header) => header !== "x-phis-token"))}
    # Core itself answers these: marked as its public name, where no Site key is taken.
    RequestHeader set ${PHIS_PUBLIC_PROXY_HEADER} "1"
  </LocationMatch>

  # Everything else is not published here.
  RedirectMatch 404 "^/(?!api/hooks/|api/addons/|api/v1/tr$|api/v1/locales$|\\.well-known/acme-challenge/)"`;
  const head = `# The API host of the phis Site ${input.site}, written by phis api nginx --format apache. Written whole each time: change the flags, not the file.
# Modules: a2enmod ${requiredPhisApiApacheModules(input.tls).join(" ")}
`;
  const challenge = renderApacheAcmeChallenge("phis api tls");
  if (!input.tls) {
    return `${head}
<VirtualHost *:80>
  ServerName ${input.host}

${challenge}

${doors}
</VirtualHost>
`;
  }
  return `${head}
<VirtualHost *:80>
  ServerName ${input.host}

${challenge}

${renderApacheHttpsRedirect(input.host)}
</VirtualHost>

<VirtualHost *:443>
  ServerName ${input.host}

${renderApacheSslLines(input.host)}

  Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
${doors}
</VirtualHost>
`;
}

async function readApiInput(deps: PhisApiCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  return {
    site: site.key,
    host: readApiHost(flags),
    upstream: readUpstream(flags),
    core: optional(flags, "core") ? readUpstream(new Map([["upstream", optional(flags, "core") as string]])) : readDefaultCoreOrigin(deps.root),
  };
}

/** `phis api nginx [--format nginx|apache]`: prints the host's file, or with `--write` (nginx) puts it in place and reloads. */
export async function configureApiNginx(deps: PhisApiCommandDeps, flags: FlagMap) {
  const format = optional(flags, "format") ?? "nginx";
  if (format !== "nginx" && format !== "apache") throw new Error(`--format "${format}" is not one of: nginx, apache.`);
  const input = await readApiInput(deps, flags);
  const tls = flags.get("tls") === true;
  const content = format === "apache" ? renderPhisApiApacheConfig({ ...input, tls }) : renderPhisApiNginxConfig({ ...input, tls });
  const base = { ok: true, action: "api.nginx" as const, format, site: input.site, host: input.host, content };
  if (flags.get("write") !== true) return { ...base, written: null };
  if (format !== "nginx") throw new Error("--write writes nginx on this host; place the Apache file yourself (leave out --write).");
  return { ...base, written: writeNginx(input.host, content) };
}

/** `phis api tls`: the plain file, a certificate over its challenge, then the HTTPS file. */
export async function obtainApiTls(deps: PhisApiCommandDeps, flags: FlagMap) {
  const input = await readApiInput(deps, flags);
  writeNginx(input.host, renderPhisApiNginxConfig({ ...input, tls: false }));
  const certificate = obtainPhiCertificate({ kind: "nginx", domain: input.host, email: optional(flags, "email") ?? null });
  const written = writeNginx(input.host, renderPhisApiNginxConfig({ ...input, tls: true }));
  return { ok: true, action: "api.tls" as const, site: input.site, host: input.host, certificate: certificate.command, written };
}

export async function runPhisApiCommand(deps: PhisApiCommandDeps, command: string | undefined, flags: FlagMap) {
  switch (command) {
    case "nginx": return configureApiNginx(deps, flags);
    case "tls": return obtainApiTls(deps, flags);
    default:
      throw new Error("Unknown api command. Use: nginx, tls");
  }
}
