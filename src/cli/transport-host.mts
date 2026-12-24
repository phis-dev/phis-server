/*
 * `phis transport nginx|apache|caddy|tls`: the web server name other Site hosts reach this Core by. It
 * forwards `/api/v1/*` and `/api/site/*` and nothing else, never the operator's routes, to the transport port
 * (`api.transportPort`), where Core answers a confirmed Site key alone, and writes `x-phis-transport-address`
 * over whatever arrived -- the sender Core counts by. Without `--tls` it serves only the certificate
 * challenge: no key ever crosses the network in plain HTTP.
 */

import { isIP } from "node:net";

import { PHIS_TRANSPORT_ADDRESS_HEADER } from "@phis/contracts/http";

import { readMergedPhiConfigSync, validatePhiConfig } from "../lib/config-files-cli.ts";
import { renderApacheAcmeChallenge, renderApacheHttpsRedirect, renderApacheSslLines } from "../lib/proxy-tls-blocks.ts";
import { PHI_TRANSPORT_BIND } from "../lib/transport-listener.ts";
import { findPhiSiblingStageOnPort } from "../lib/transport-siblings.ts";
import { NGINX_ACME_WEBROOT, optional, writeNginx, type FlagMap } from "./cdn.mts";
import { formatPhiStageOrigin, obtainPhiCertificate, readPhiStageListen } from "./proxy.mts";

export type PhisTransportHostInput = {
  host: string;
  /** The addresses (IP or CIDR) that may connect; empty: every address may try. */
  allow: readonly string[];
  tls: boolean;
  /** The origin of Core's transport port: the loopback, with `api.transportPort`. */
  core: string;
};

const HOST_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

export function assertPhisTransportHost(value: string | undefined) {
  const host = (value ?? "").trim().toLowerCase();
  if (!host) throw new Error("Missing --host.");
  if (!HOST_PATTERN.test(host)) throw new Error(`--host "${host}" is not a host name.`);
  return host;
}

export function assertPhisTransportAllow(values: readonly string[]) {
  return values.map((value) => {
    const [address = "", prefix, ...rest] = value.trim().split("/");
    const version = isIP(address);
    const bits = version === 4 ? 32 : 128;
    if (
      !version || rest.length > 0 ||
      (prefix !== undefined && (!/^\d{1,3}$/u.test(prefix) || Number(prefix) > bits))
    ) {
      throw new Error(`--allow "${value}" is not an address or CIDR range.`);
    }
    return value.trim();
  });
}

const head = (input: PhisTransportHostInput, tool: string) =>
  `# The transport host of this PhiS installation: Site hosts reach Core here, each with its Site's key.
# Written by phis transport ${tool}. Written whole each time: change the flags, not the file.`;

export function renderPhisTransportNginxConfig(input: PhisTransportHostInput) {
  const challenge = `server {
  listen 80;
  listen [::]:80;
  server_name ${input.host};

  location /.well-known/acme-challenge/ {
    root ${NGINX_ACME_WEBROOT};
  }
  location / {
    return 301 https://$host$request_uri;
  }
}`;
  if (!input.tls) return `${head(input, "nginx")}\n${challenge}\n`;
  const allow = input.allow.length > 0
    ? `  # Only these addresses.\n${input.allow.map((address) => `  allow ${address};`).join("\n")}\n  deny all;\n`
    : "";
  return `${head(input, "nginx")}
limit_req_zone $binary_remote_addr zone=phis_transport:10m rate=200r/s;

${challenge}

server {
  listen 443 ssl;
  listen [::]:443 ssl;
  server_name ${input.host};
  ssl_certificate     /etc/letsencrypt/live/${input.host}/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/${input.host}/privkey.pem;
  client_max_body_size 2g;
${allow}
  location ^~ /api/v1/operator/ {
    return 404;
  }
  location ~ ^/api/(v1|site)/ {
    limit_req zone=phis_transport burst=400 nodelay;
    limit_req_status 429;
    proxy_pass ${input.core};
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $http_host;
    # The sender Core counts by; written over whatever arrived.
    proxy_set_header ${PHIS_TRANSPORT_ADDRESS_HEADER} $remote_addr;
    # The Site names its visitor itself, one entry; Core believes it once the key is confirmed.
    proxy_set_header X-Forwarded-For $http_x_forwarded_for;
    proxy_set_header X-Forwarded-Host $http_x_forwarded_host;
    proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;
    proxy_set_header X-Real-IP "";
    proxy_request_buffering off;
    proxy_read_timeout 300s;
  }
  location / {
    return 404;
  }
}
`;
}

export function requiredPhisTransportApacheModules() {
  return ["proxy", "proxy_http", "headers", "alias", "ssl"];
}

export function renderPhisTransportApacheConfig(input: PhisTransportHostInput) {
  const challenge = renderApacheAcmeChallenge("phis transport tls");
  const plain = `<VirtualHost *:80>
  ServerName ${input.host}

${challenge}

${renderApacheHttpsRedirect(input.host)}
</VirtualHost>`;
  const header = `${head(input, "apache")}
# Modules: a2enmod ${requiredPhisTransportApacheModules().join(" ")}
# Apache has no request limit of its own here: Core's apply, and --allow is recommended.`;
  if (!input.tls) return `${header}\n\n${plain}\n`;
  const allow = input.allow.length > 0
    ? `\n  <Location "/">\n    Require ip ${input.allow.join(" ")}\n  </Location>\n`
    : "";
  return `${header}

${plain}

<VirtualHost *:443>
  ServerName ${input.host}

${renderApacheSslLines(input.host)}

  ProxyRequests Off
  ProxyPreserveHost On
  # X-Forwarded-* stay as the Site sent them; Core believes them once the key is confirmed.
  ProxyAddHeaders Off
  LimitRequestBody 2147483647
  # mod_proxy_http drops every header a client names in \`Connection:\`, after RequestHeader has set it: without
  # this line a client could take the transport header off again. Nothing here upgrades a connection.
  RequestHeader unset Connection
  # The sender Core counts by; written over whatever arrived.
  RequestHeader set ${PHIS_TRANSPORT_ADDRESS_HEADER} "%{REMOTE_ADDR}s"
  RequestHeader unset X-Real-IP
${allow}
  RedirectMatch 404 "^/(?!api/(v1|site)/)"
  RedirectMatch 404 "^/api/v1/operator(/|$)"
  ProxyPassMatch "^/api/v1/operator(/|$)" !
  ProxyPassMatch "^/api/(v1|site)/(.*)$" "${input.core}/api/$1/$2" connectiontimeout=5 timeout=300
</VirtualHost>
`;
}

export function renderPhisTransportCaddyConfig(input: PhisTransportHostInput) {
  const lines = [
    head(input, "caddy"),
    "# Caddy has no request limit built in: Core's apply, and --allow is recommended.",
    `${input.tls ? input.host : `http://${input.host}`} {`,
  ];
  if (!input.tls) {
    // Plain HTTP carries no keys: nothing is forwarded until the host is written with --tls.
    lines.push("\trespond 404", "}");
    return `${lines.join("\n")}\n`;
  }
  lines.push("\trequest_body {", "\t\tmax_size 2GB", "\t}");
  if (input.allow.length > 0) lines.push(`\t@phis_denied not remote_ip ${input.allow.join(" ")}`);
  lines.push(
    "\t@phis_operator path /api/v1/operator /api/v1/operator/*",
    "\t@phis_api path /api/v1/* /api/site/*",
    "\troute {",
    ...(input.allow.length > 0 ? ["\t\trespond @phis_denied 403"] : []),
    "\t\trespond @phis_operator 404",
    `\t\treverse_proxy @phis_api ${input.core.replace(/^http:\/\//u, "")} {`,
    "\t\t\t# The sender Core counts by; written over whatever arrived.",
    `\t\t\theader_up ${PHIS_TRANSPORT_ADDRESS_HEADER} {remote_host}`,
    "\t\t\theader_up X-Forwarded-For {header.X-Forwarded-For}",
    "\t\t\theader_up X-Forwarded-Host {header.X-Forwarded-Host}",
    "\t\t\theader_up X-Forwarded-Proto {header.X-Forwarded-Proto}",
    "\t\t\theader_up -X-Real-IP",
    "\t\t\ttransport http {",
    "\t\t\t\tresponse_header_timeout 300s",
    "\t\t\t\tkeepalive 4s",
    "\t\t\t}",
    "\t\t}",
    "\t\trespond 404",
    "\t}",
    "}",
  );
  return `${lines.join("\n")}\n`;
}

const RENDER = {
  nginx: renderPhisTransportNginxConfig,
  apache: renderPhisTransportApacheConfig,
  caddy: renderPhisTransportCaddyConfig,
} as const;

/** Where the web server sends: the configured transport port, which Core opens on the loopback alone. */
export function readPhisTransportOrigin(root: string) {
  const config = readMergedPhiConfigSync(root);
  const problem = validatePhiConfig(config).find((issue) => issue.startsWith("api.transportPort"));
  if (problem) throw new Error(problem);
  const port = config.api?.transportPort;
  if (port === undefined) {
    throw new Error(
      "api.transportPort is not set. Name a free port in config/phis-runtime.json (as 5311), restart the " +
        "instance and run this again.",
    );
  }
  const listen = readPhiStageListen(root);
  if (port === listen.port) throw new Error(`api.transportPort ${port} is the port the instance serves on; name another.`);
  const sibling = findPhiSiblingStageOnPort(port, root);
  if (sibling) throw new Error(`api.transportPort ${port} is the port stage "${sibling}" serves on; name another.`);
  return formatPhiStageOrigin({ host: PHI_TRANSPORT_BIND, port });
}

export async function runPhisTransportCommand(
  deps: { root: string },
  command: string | undefined,
  flags: FlagMap,
  allow: readonly string[],
) {
  const input = {
    host: assertPhisTransportHost(optional(flags, "host")),
    allow: assertPhisTransportAllow(allow),
    core: readPhisTransportOrigin(deps.root),
  };
  if (command === "tls") {
    writeNginx(input.host, renderPhisTransportNginxConfig({ ...input, tls: false }));
    const certificate = obtainPhiCertificate({ kind: "nginx", domain: input.host, email: optional(flags, "email") ?? null });
    const written = writeNginx(input.host, renderPhisTransportNginxConfig({ ...input, tls: true }));
    return { ok: true, action: "transport.tls" as const, host: input.host, certificate: certificate.command, written };
  }
  if (command !== "nginx" && command !== "apache" && command !== "caddy") {
    throw new Error("Unknown transport command. Use: nginx, apache, caddy, tls");
  }
  const content = RENDER[command]({ ...input, tls: flags.get("tls") === true });
  const base = { ok: true, action: "transport.config" as const, format: command, host: input.host, content };
  if (flags.get("write") !== true) return { ...base, written: null };
  if (command !== "nginx") throw new Error(`--write writes nginx; place the ${command} file yourself (leave out --write).`);
  return { ...base, written: writeNginx(input.host, content) };
}
