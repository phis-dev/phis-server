import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  PHI_ACME_WEBROOT,
  type PhiProxyKind,
  renderApacheAcmeChallenge,
  renderApacheHttpsRedirect,
  renderApacheSslLines,
  renderNginxAcmeChallenge,
  renderNginxHttpsRedirect,
  renderNginxSslLines,
} from "../lib/proxy-tls-blocks.ts";
import { renderCaddySiteBlock } from "../lib/caddy-blocks.ts";
import { PHIS_PROXY_CLEARED_HEADERS, PHIS_PUBLIC_PROXY_HEADER } from "../lib/proxy-cleared-headers.ts";
import { writePhiStageConfigFileSync } from "../lib/config-core.ts";
import {
  type PhiServerProxyRecord,
  readPhiServerProxyRecord,
  resolvePhiProxyRecordPath,
} from "../lib/server-proxy-record.ts";
import {
  commandExists,
  describePhiLinuxOnly,
  reloadPhiWebServer,
  resolvePhiStageNameFor,
  resolvePhiStageServiceName,
  runPhiSystemCommand,
  type PhiCommandStep,
} from "./service.mts";
import {
  applyPhiCaddyConfig,
  isPhiCaddyInstalled,
  reloadPhiCaddy,
  resolvePhiCaddyLayout,
  validatePhiCaddy,
} from "./caddy.mts";

export { commandExists, runPhiSystemCommand, type PhiCommandStep } from "./service.mts";
export { certificatePaths, PHI_ACME_WEBROOT, type PhiProxyKind } from "../lib/proxy-tls-blocks.ts";
export {
  type PhiServerProxyRecord,
  readPhiServerProxyRecord,
  resolvePhiProxyRecordPath,
} from "../lib/server-proxy-record.ts";

/**
 * The web server in front of the server itself: `phis proxy config` and `phis proxy tls`.
 *
 * The Debian package copies a template into `sites-available/phis.conf` with a placeholder host name and a
 * plain-HTTP `X-Forwarded-Proto`. On a real host three hand edits followed: the host name, the Apache modules
 * named only in a comment, and -- after `certbot --apache` copied the :80 virtual host to :443 --
 * `X-Forwarded-Proto "http"` in the copy, which tells the server every request came in unencrypted. This
 * writes the file for the domain and the scheme it is actually served on, so none of that is left.
 *
 * Caddy (caddy.mts) is the third, and the one that also runs on Windows: it obtains its certificate itself,
 * so for Caddy `proxy tls` only writes the file with the host name as its address.
 *
 * A Site's own proxy configuration is `phis site config nginx|apache|caddy`; this is only the server's.
 */

export type PhiServerProxyInput = {
  kind: PhiProxyKind;
  domain: string;
  tls: boolean;
  /** The loopback ports of the instances of this stage. */
  ports: readonly number[];
  /** The address they listen on (`readPhiStageListen`); 127.0.0.1 where absent. */
  host?: string;
  /** Caddy only: the ACME account's email, as the site's `tls` directive. */
  email?: string | null;
};

const APACHE_SITE = "/etc/apache2/sites-available/phis.conf";
const NGINX_SITE = "/etc/nginx/sites-available/phis.conf";
const NGINX_ENABLED = "/etc/nginx/sites-enabled/phis.conf";

export function readPhiProxyKind(value: string | null | undefined): PhiProxyKind {
  if (value === "apache" || value === "apache2") return "apache";
  if (value === "nginx") return "nginx";
  if (value === "caddy") return "caddy";
  throw new Error(`"${value ?? ""}" is not a proxy this command writes: apache, nginx or caddy.`);
}

export function assertPhiProxyDomain(domain: string) {
  const value = domain.trim().toLowerCase();
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(value)) {
    throw new Error(`"${domain}" is not a host name, as api.example.com.`);
  }
  return value;
}

/** The modules the Apache file needs, in the order `a2enmod` takes them. */
export function requiredApacheModules(tls: boolean) {
  return ["proxy", "proxy_http", "proxy_balancer", "lbmethod_byrequests", "headers", ...(tls ? ["ssl"] : [])];
}

export function renderPhiServerProxyConfig(input: PhiServerProxyInput) {
  return input.kind === "apache" ? renderApache(input) : input.kind === "caddy" ? renderCaddy(input) : renderNginx(input);
}

const HEADER = (input: PhiServerProxyInput, tool: string) => `# Written by \`phis proxy ${tool}\` for ${input.domain}${input.tls ? " over HTTPS" : ""}.
# Written again, as a whole, by the next \`phis proxy config\` or \`phis proxy tls\`: change those flags rather
# than this file, or keep a copy of your edits.
`;

function upstream(input: PhiServerProxyInput, port: number) {
  const host = input.host ?? "127.0.0.1";
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function renderApache(input: PhiServerProxyInput) {
  const members = input.ports.map((port) => `  BalancerMember http://${upstream(input, port)} ttl=4`).join("\n");
  const challenge = renderApacheAcmeChallenge("phis proxy tls");
  const proxy = (scheme: "http" | "https") => `  # The original Host reaches the runtime with its port, which the form relay compares against the
  # browser's Referer.
  ProxyPreserveHost On
  ProxyPass /.well-known/acme-challenge/ !
  ProxyPass / balancer://phis/
  ProxyPassReverse / balancer://phis/
  RequestHeader set X-Forwarded-Proto "${scheme}"
${PHIS_PROXY_CLEARED_HEADERS.map((header) => `  RequestHeader unset ${header}`).join("\n")}
  # mod_proxy_http drops every header a client names in \`Connection:\`, after RequestHeader has set it: without
  # this line a client could take the next one off again.
  RequestHeader unset Connection
  # Core takes no Site key through its public name.
  RequestHeader set ${PHIS_PUBLIC_PROXY_HEADER} "1"`;
  const pool = `# \`ttl\` below Node's keep-alive timeout of 5 s, so a pooled connection Node has closed is never handed to
# a POST (phis-host README.md, "Web server in front of several instances").
<Proxy balancer://phis>
${members}
</Proxy>
`;
  if (!input.tls) {
    return `${HEADER(input, "config")}# Modules: a2enmod ${requiredApacheModules(false).join(" ")}

${pool}
<VirtualHost *:80>
  ServerName ${input.domain}

${challenge}

${proxy("http")}
</VirtualHost>
`;
  }
  return `${HEADER(input, "tls")}# Modules: a2enmod ${requiredApacheModules(true).join(" ")}

${pool}
<VirtualHost *:80>
  ServerName ${input.domain}

${challenge}

${renderApacheHttpsRedirect(input.domain)}
</VirtualHost>

<VirtualHost *:443>
  ServerName ${input.domain}

${renderApacheSslLines(input.domain)}

${proxy("https")}
</VirtualHost>
`;
}

function renderCaddy(input: PhiServerProxyInput) {
  const layout = resolvePhiCaddyLayout();
  return `${HEADER(input, input.tls ? "tls" : "config")}# A Caddyfile site block, taken in by ${layout.main} (${layout.directory}/*.caddyfile).${input.tls ? "\n# Caddy obtains and renews the certificate itself and redirects port 80 to HTTPS." : ""}

${renderCaddySiteBlock({ host: input.domain, tls: input.tls, email: input.email, upstreams: input.ports.map((port) => upstream(input, port)), clearedHeaders: PHIS_PROXY_CLEARED_HEADERS, setHeaders: [[PHIS_PUBLIC_PROXY_HEADER, "1"]] })}`;
}

function renderNginx(input: PhiServerProxyInput) {
  const servers = input.ports.map((port) => `  server ${upstream(input, port)};`).join("\n");
  const location = `  location / {
    proxy_pass http://phis;
    proxy_http_version 1.1;
    # \`$http_host\` rather than \`$host\`: the form relay compares it, port included, with the Referer.
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $phis_connection;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
${PHIS_PROXY_CLEARED_HEADERS.map((header) => `    proxy_set_header ${header} "";`).join("\n")}
    # Core takes no Site key through its public name.
    proxy_set_header ${PHIS_PUBLIC_PROXY_HEADER} 1;
  }`;
  const challenge = renderNginxAcmeChallenge("phis proxy tls");
  const head = `${HEADER(input, input.tls ? "tls" : "config")}# In nginx's http context (Debian's sites-enabled/*), where \`map\` and \`upstream\` are allowed.

map $http_upgrade $phis_connection {
  default upgrade;
  ""      "";
}

upstream phis {
${servers}
  keepalive 64;
  # Below Node's keep-alive timeout of 5 s (phis-host README.md, "Web server in front of several instances").
  keepalive_timeout 4s;
}
`;
  if (!input.tls) {
    return `${head}
server {
  listen 80;
  server_name ${input.domain};

${challenge}

${location}
}
`;
  }
  return `${head}
server {
  listen 80;
  server_name ${input.domain};

${challenge}

${renderNginxHttpsRedirect()}
}

server {
${renderNginxSslLines(input.domain)}

${location}
}
`;
}

/**
 * Where this stage's instance listens: `PORT` and `HOSTNAME` of the stage's `.env` (which overrides what the
 * unit sets), else 127.0.0.1:5301. Next listens on one address: with a tunnel's address here, local Sites
 * and the web server use that one too.
 */
export function readPhiStageListen(root: string): { host: string; port: number } {
  const envPath = path.join(root, ".env");
  const env = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
  const host = /^HOSTNAME=(.*)$/mu.exec(env)?.[1]?.trim().replace(/^(["'])(.*)\1$/u, "$2").trim();
  // A wildcard is reached over the loopback of its family.
  const reachable = !host || host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return { host: reachable, port: readPhiStagePorts(root)[0]! };
}

/** `http://host:port`, an IPv6 address in brackets. */
export function formatPhiStageOrigin(listen: { host: string; port: number }) {
  return `http://${listen.host.includes(":") ? `[${listen.host}]` : listen.host}:${listen.port}`;
}

/** The loopback ports this stage's instances listen on: `PORT` of the stage's `.env`, else the package's 5301. */
export function readPhiStagePorts(root: string): number[] {
  const envPath = path.join(root, ".env");
  if (existsSync(envPath)) {
    const match = /^PORT=(\d+)\s*$/mu.exec(readFileSync(envPath, "utf8"));
    if (match) return [Number(match[1])];
  }
  return [5301];
}

/**
 * The stage's service for a stage root: `phis@<stage>.service` for `/srv/phis/stages/<stage>`, and on Windows
 * `phis-<stage>` for `%ProgramData%\phis\stages\<stage>` (`service.mts`); null for any other root.
 */
export function resolvePhiStageUnit(root: string, platform: NodeJS.Platform = process.platform) {
  const stage = resolvePhiStageNameFor(root, platform);
  return stage ? resolvePhiStageServiceName(stage, platform) : null;
}

/**
 * Whether phis can write this web server here: Apache, nginx or Caddy as Debian lays them out; on Windows
 * Caddy alone (caddy.mts).
 */
export function isPhiProxyInstalled(kind: PhiProxyKind, platform: NodeJS.Platform = process.platform) {
  if (kind === "caddy") return isPhiCaddyInstalled(platform);
  if (platform === "win32") return false;
  return kind === "apache"
    ? existsSync("/etc/apache2/sites-available") && commandExists("apache2ctl")
    : existsSync("/etc/nginx/sites-available") && commandExists("nginx");
}

/** Apache, nginx or Caddy, whichever one is installed here; null for none, an error for several unless one is named. */
export function detectPhiProxyKind(named: string | null): PhiProxyKind | null {
  if (named) return readPhiProxyKind(named);
  const installed = (["apache", "nginx", "caddy"] as const).filter((kind) => isPhiProxyInstalled(kind));
  if (installed.length > 1) {
    throw new Error(`${installed.join(" and ")} are installed: name the one in front of PhiS with --proxy apache|nginx|caddy.`);
  }
  return installed[0] ?? null;
}

/**
 * Writes the file, enables what it needs, checks the server's configuration and reloads it.
 *
 * Only on a host where that web server is installed -- the caller decides that with `isPhiProxyInstalled`.
 * A configuration the check refuses is not reloaded: the running server keeps serving what it had.
 */
export type PhiServerProxyApplyResult = {
  path: string;
  steps: PhiCommandStep[];
  content: string;
  /** The Apache modules this run switched on that were off before it; the ones removal may switch off. */
  enabledModules: string[];
};

function isApacheModuleEnabled(module: string) {
  return existsSync(`/etc/apache2/mods-enabled/${module}.load`);
}

export function applyPhiServerProxyConfig(input: PhiServerProxyInput): PhiServerProxyApplyResult {
  const steps: PhiCommandStep[] = [];
  const content = renderPhiServerProxyConfig(input);
  if (input.kind === "caddy") {
    const result = applyPhiCaddyConfig(content);
    return { path: result.path, steps: result.steps, content, enabledModules: [] };
  }
  mkdirSync(path.join(PHI_ACME_WEBROOT, ".well-known", "acme-challenge"), { recursive: true, mode: 0o755 });
  if (input.kind === "apache") {
    const modules = requiredApacheModules(input.tls);
    // What a2enmod pulls in besides, as `proxy_balancer` pulls in `slotmem_shm`, is the run's too.
    const watched = [...modules, "slotmem_shm"];
    const offBefore = watched.filter((module) => !isApacheModuleEnabled(module));
    writeFileSync(APACHE_SITE, content, { mode: 0o644 });
    steps.push(runPhiSystemCommand("a2enmod", ["-q", ...modules]));
    const enabledModules = offBefore.filter(isApacheModuleEnabled);
    steps.push(runPhiSystemCommand("a2ensite", ["-q", "phis"]));
    steps.push(runPhiSystemCommand("apache2ctl", ["configtest"]));
    steps.push(reloadPhiWebServer("apache2", "reload-or-restart"));
    return { path: APACHE_SITE, steps, content, enabledModules };
  }
  writeFileSync(NGINX_SITE, content, { mode: 0o644 });
  if (!existsSync(NGINX_ENABLED)) {
    symlinkSync(NGINX_SITE, NGINX_ENABLED);
    steps.push({ command: `ln -s ${NGINX_SITE} ${NGINX_ENABLED}`, ok: true, output: "" });
  }
  steps.push(runPhiSystemCommand("nginx", ["-t"]));
  steps.push(reloadPhiWebServer("nginx", "reload-or-restart"));
  return { path: NGINX_SITE, steps, content, enabledModules: [] };
}

function sha256(content: string | Buffer) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * The record after one more write: the file as it now is, and the modules and certificate of every earlier
 * run kept, since a second `proxy config` that found the modules on did not make them anybody else's.
 */
export function mergePhiServerProxyRecord(
  previous: PhiServerProxyRecord | null,
  input: {
    kind: PhiProxyKind;
    domain: string;
    tls: boolean;
    result: PhiServerProxyApplyResult;
    certificate?: string | null;
    email?: string | null;
  },
  now = new Date(),
): PhiServerProxyRecord {
  const sameHost = previous && previous.kind === input.kind;
  if (input.kind === "caddy") {
    return {
      version: 1,
      kind: "caddy",
      domain: input.domain,
      tls: input.tls,
      path: input.result.path,
      enabledPath: resolvePhiCaddyLayout().main,
      sha256: sha256(input.result.content),
      enabledModules: [],
      acmeWebroot: null,
      certificate: null,
      acmeEmail: input.email ?? null,
      writtenAt: now.toISOString(),
    };
  }
  return {
    version: 1,
    kind: input.kind,
    domain: input.domain,
    tls: input.tls,
    path: input.result.path,
    enabledPath: input.kind === "apache" ? "/etc/apache2/sites-enabled/phis.conf" : NGINX_ENABLED,
    sha256: sha256(input.result.content),
    enabledModules: [...new Set([...(sameHost ? previous.enabledModules : []), ...input.result.enabledModules])],
    acmeWebroot: PHI_ACME_WEBROOT,
    certificate: input.certificate ?? (sameHost && previous.domain === input.domain ? previous.certificate : null),
    writtenAt: now.toISOString(),
  };
}

export function writePhiServerProxyRecord(root: string, record: PhiServerProxyRecord) {
  const file = resolvePhiProxyRecordPath(root);
  writePhiStageConfigFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}

export type PhiProxyRemovalStep = { action: string; done: boolean; note?: string };

/**
 * What removing a recorded proxy would do on this host, read without changing anything.
 *
 * A file whose content is no longer what phis wrote stays: the operator changed it, and it is theirs.
 */
export function planPhiServerProxyRemoval(record: PhiServerProxyRecord) {
  const fileState = !existsSync(record.path)
    ? "missing" as const
    : sha256(readFileSync(record.path)) === record.sha256 ? "unchanged" as const : "changed" as const;
  let enabled = false;
  try {
    enabled = lstatSync(record.enabledPath).isSymbolicLink() &&
      path.resolve(path.dirname(record.enabledPath), readlinkSync(record.enabledPath)) === record.path;
  } catch {
    enabled = false;
  }
  return {
    record,
    fileState,
    enabled,
    modules: record.kind === "apache" ? record.enabledModules.filter(isApacheModuleEnabled) : [],
    acmeWebroot: record.acmeWebroot && existsSync(record.acmeWebroot) ? record.acmeWebroot : null,
    certificate: record.kind !== "caddy" && record.certificate && existsSync(`/etc/letsencrypt/renewal/${record.certificate}.conf`)
      ? record.certificate
      : null,
  };
}

export type PhiServerProxyRemovalPlan = ReturnType<typeof planPhiServerProxyRemoval>;

/**
 * Carries the plan out: disable the site, remove the file if it is still phis's, switch off the modules
 * phis switched on, check and reload, then the challenge directory and, unless kept, the certificate.
 *
 * Modules go only if the web server still passes its check without them; otherwise they are switched on
 * again and named, because another site took them up since.
 */
export function removePhiServerProxyConfig(plan: PhiServerProxyRemovalPlan, options: { keepCertificate: boolean }) {
  const steps: PhiProxyRemovalStep[] = [];
  const { record } = plan;
  if (record.kind === "caddy") return removePhiCaddyServerProxy(plan);
  const service = record.kind === "apache" ? "apache2" : "nginx";
  const check = () => record.kind === "apache"
    ? runPhiSystemCommand("apache2ctl", ["configtest"])
    : runPhiSystemCommand("nginx", ["-t"]);

  if (plan.enabled) {
    if (record.kind === "apache") runPhiSystemCommand("a2dissite", ["-q", path.basename(record.path, ".conf")]);
    else rmSync(record.enabledPath, { force: true });
    steps.push({ action: `disabled ${record.enabledPath}`, done: true });
  }
  if (plan.fileState === "unchanged") {
    rmSync(record.path, { force: true });
    steps.push({ action: `removed ${record.path}`, done: true });
  } else if (plan.fileState === "changed") {
    steps.push({ action: `kept ${record.path}`, done: false, note: "changed since PhiS wrote it" });
  }
  if (plan.modules.length > 0) {
    // Dependents ahead of what they depend on: `lbmethod_byrequests` before `proxy_balancer`, that before
    // `slotmem_shm`, and every `proxy_*` before `proxy`.
    const order = ["lbmethod_byrequests", "proxy_balancer", "slotmem_shm", "proxy_http", "proxy", "headers", "ssl"];
    const modules = [...plan.modules].sort((a, b) => order.indexOf(a) - order.indexOf(b));
    runPhiSystemCommand("a2dismod", ["-q", "-f", ...modules]);
    try {
      check();
      steps.push({ action: `a2dismod ${modules.join(" ")}`, done: true });
    } catch {
      runPhiSystemCommand("a2enmod", ["-q", ...plan.modules]);
      steps.push({
        action: `kept modules ${plan.modules.join(" ")}`,
        done: false,
        note: "the web server's check failed without them; another site uses them",
      });
    }
  }
  if (plan.enabled || plan.fileState === "unchanged" || plan.modules.length > 0) {
    check();
    reloadPhiWebServer(service, "reload");
    steps.push({ action: `reloaded ${service}`, done: true });
  }
  if (plan.acmeWebroot) {
    rmSync(plan.acmeWebroot, { recursive: true, force: true });
    steps.push({ action: `removed ${plan.acmeWebroot}`, done: true });
  }
  if (plan.certificate) {
    if (options.keepCertificate) {
      steps.push({ action: `kept certificate ${plan.certificate}`, done: false, note: "--keep-certificate" });
    } else {
      runPhiSystemCommand("certbot", ["delete", "--cert-name", plan.certificate, "--non-interactive"]);
      steps.push({ action: `certbot delete --cert-name ${plan.certificate}`, done: true });
    }
  }
  return steps;
}

/**
 * Caddy's part of a removal: the file if it is still phis's, then Caddy checked and told to read its files
 * again. The import line stays in the main Caddyfile (a glob that matches nothing is no error), and so do
 * Caddy's certificates, which it manages itself, and on Windows its service.
 */
function removePhiCaddyServerProxy(plan: PhiServerProxyRemovalPlan) {
  const steps: PhiProxyRemovalStep[] = [];
  const { record } = plan;
  if (plan.fileState === "unchanged") {
    rmSync(record.path, { force: true });
    steps.push({ action: `removed ${record.path}`, done: true });
    validatePhiCaddy(resolvePhiCaddyLayout());
    const reloaded = reloadPhiCaddy();
    steps.push(reloaded ? { action: "reloaded caddy", done: true } : { action: "caddy not reloaded", done: false, note: "it does not run" });
  } else if (plan.fileState === "changed") {
    steps.push({ action: `kept ${record.path}`, done: false, note: "changed since PhiS wrote it" });
  }
  return steps;
}

/**
 * A certificate for the server's domain, by certbot's webroot challenge.
 *
 * The proxy file already answers `/.well-known/acme-challenge/` from `PHI_ACME_WEBROOT` on port 80, so
 * certbot needs no web server plugin and touches no configuration. Renewal stays certbot's (its timer),
 * with a deploy hook that reloads the web server so the renewed certificate is used.
 */
export function obtainPhiCertificate(input: { kind: PhiProxyKind; domain: string; email: string | null }) {
  if (process.platform === "win32") {
    throw new Error(describePhiLinuxOnly("Obtaining a certificate with certbot"));
  }
  if (!commandExists("certbot")) {
    throw new Error("certbot is not installed: apt install certbot");
  }
  mkdirSync(path.join(PHI_ACME_WEBROOT, ".well-known", "acme-challenge"), { recursive: true, mode: 0o755 });
  return runPhiSystemCommand("certbot", [
    "certonly",
    "--webroot",
    "-w", PHI_ACME_WEBROOT,
    "-d", input.domain,
    "--non-interactive",
    "--agree-tos",
    ...(input.email ? ["-m", input.email] : ["--register-unsafely-without-email"]),
    "--keep-until-expiring",
    "--deploy-hook", `systemctl reload ${input.kind === "apache" ? "apache2" : "nginx"}`,
  ]);
}

/**
 * `applyPhiServerProxyConfig`, and the record of it in the stage it serves, so `phis stage remove` can take
 * exactly that away again. Every writer goes through this: `proxy config --write`, `proxy tls` and
 * `phis install`.
 */
export function applyAndRecordPhiServerProxyConfig(
  root: string,
  input: PhiServerProxyInput,
  options: { certificate?: string | null } = {},
) {
  const previous = readPhiServerProxyRecord(root);
  // Caddy's account email is kept by the record, so a later write without `--email` keeps it in the file.
  if (input.kind === "caddy" && input.email === undefined && previous?.kind === "caddy") {
    input = { ...input, email: previous.acmeEmail ?? null };
  }
  const result = applyPhiServerProxyConfig(input);
  const record = mergePhiServerProxyRecord(previous, {
    kind: input.kind,
    domain: input.domain,
    tls: input.tls,
    result,
    certificate: options.certificate,
    email: input.email,
  });
  return { ...result, record, recordPath: writePhiServerProxyRecord(root, record) };
}
