import type { Pool } from "pg";

import { obtainPhiCertificate, readPhiStagePorts } from "./proxy.mts";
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
  return `http://127.0.0.1:${readPhiStagePorts(root)[0]}`;
}

function readApiHost(flags: FlagMap) {
  const host = (optional(flags, "host") ?? "").toLowerCase();
  if (!host) throw new Error("Missing --host.");
  if (!PHIS_API_HOST_PATTERN.test(host)) throw new Error(`--host "${host}" is not a host name.`);
  return host;
}

/** The server blocks of an API host: an allowlist of paths to the Site and to the Core, a 404 for the rest. */
export function renderPhisApiNginxConfig(input: { site: string; host: string; upstream: string; core: string; tls: boolean }) {
  // The Site's proxy sets the Site key and the token itself; nothing a caller sends under these names
  // may reach it, and a caller's own credentials are no business of a public endpoint.
  const stripped = [
    "        proxy_set_header Authorization \"\";",
    "        proxy_set_header x-phis-site-key \"\";",
    "        proxy_set_header x-phis-token \"\";",
    "        proxy_set_header x-phis-internal-token \"\";",
    "        proxy_set_header x-phis-actions-key \"\";",
    "        proxy_set_header x-phis-user \"\";",
  ];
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
  const mirrorStripped = stripped.filter((line) => !line.includes("x-phis-token"));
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

async function readApiInput(deps: PhisApiCommandDeps, flags: FlagMap) {
  const site = await requireSite(deps.pool, flags);
  return {
    site: site.key,
    host: readApiHost(flags),
    upstream: readUpstream(flags),
    core: optional(flags, "core") ? readUpstream(new Map([["upstream", optional(flags, "core") as string]])) : readDefaultCoreOrigin(deps.root),
  };
}

/** `phis api nginx`: prints the host's file, or with `--write` puts it in place and reloads. */
export async function configureApiNginx(deps: PhisApiCommandDeps, flags: FlagMap) {
  const input = await readApiInput(deps, flags);
  const content = renderPhisApiNginxConfig({ ...input, tls: flags.get("tls") === true });
  if (flags.get("write") !== true) return { ok: true, action: "api.nginx" as const, site: input.site, host: input.host, written: null, content };
  return { ok: true, action: "api.nginx" as const, site: input.site, host: input.host, written: writeNginx(input.host, content), content };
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
