import { chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { PHIS_CDN_MINT_NONCE_LENGTH, PHIS_CDN_SIGNED_PATH_PREFIX, PHIS_CDN_SIGNED_PAYLOAD_SEPARATOR } from "@phis/contracts/addon";

import { PHIS_CDN_SIGNING_SECRET_PATTERN } from "../lib/cdn-core.ts";
import { PHI_ACME_WEBROOT, renderApacheAcmeChallenge, renderApacheHttpsRedirect, renderApacheSslLines } from "../lib/proxy-tls-blocks.ts";

/*
 * The web server in front of a Site's CDN, in the three forms phis writes: nginx (the reference), Apache and
 * Caddy. Each serves the public bucket as it is -- GET only, `immutable` on a file, `no-store` on anything
 * else, `attachment`, `nosniff` -- and, where the CDN has a private bucket, `/.p/<key>?e&n&s`: a minted
 * address (`cdn-deliver:v1`) checked against the contract's scheme before the private bucket is asked.
 *
 * The scheme is `phisCdnSignedPayload`: `s` is the base64url MD5 of `"<e>|<uri>|<n> <secret>"`, `uri` the
 * decoded path, `|` the contract's separator, which no key and no nonce holds. nginx checks it with `secure_link`; Apache has no such module and no expression that turns
 * an MD5 into base64, so a few lines of Lua (mod_lua, shipped with Apache) compute it; Caddy has neither
 * and is refused for a CDN with a private bucket rather than rendered without its check.
 *
 * The signing secret is never part of what is printed: it lives in a file of its own, readable by root and
 * the web server's group, which the printed file includes or the Lua reads.
 *
 * The storage's web port picks the bucket by the `Host` it is asked with, so the public side never passes
 * the visitor's `Host` (nor a host from an absolute URI in the request line) on: it asks with the CDN's own
 * host, the public bucket's name. Otherwise a visitor who names the private bucket's alias, on a vhost that
 * answers unknown names, reads a Private file without a signature.
 *
 * A minted nonce is exactly `PHIS_CDN_MINT_NONCE_LENGTH` base64url characters, and each file checks that
 * before the signature. The separator already keeps the address of `x.zip.sig` from opening `x.zip` with
 * `n=.sig<nonce>`; the length check refuses any nonce Core did not mint before a digest is computed.
 */

export type PhisCdnWebServerFormat = "nginx" | "apache" | "caddy";

export function readPhisCdnWebServerFormat(value: string | undefined): PhisCdnWebServerFormat {
  if (value === undefined || value === "nginx") return "nginx";
  if (value === "apache" || value === "apache2") return "apache";
  if (value === "caddy") return "caddy";
  throw new Error(`--format "${value}" is not one of: nginx, apache, caddy.`);
}

/** What the private side of a CDN host needs: the private bucket's name as the storage's web port takes it, and where the secret lies. */
export type PhisCdnPrivateHostInput = {
  /** The Host header the storage's web port serves the private bucket under (Garage: the bucket's alias). */
  bucketHost: string;
  /** The file holding the signing secret in the format's syntax. */
  secretFile: string;
  /** Apache only: the Lua file that checks the signature. */
  luaFile?: string;
};

export type PhisCdnHostInput = {
  host: string;
  upstream: string;
  tls: boolean;
  private: PhisCdnPrivateHostInput | null;
};

/** Between expiry, path and nonce in the signed text (`phisCdnSignedPayload`). */
const SEP = PHIS_CDN_SIGNED_PAYLOAD_SEPARATOR;

/** What a minted nonce is, as a regular expression nginx reads: base64url, of exactly the minted length. */
const NONCE_PATTERN = `^[A-Za-z0-9_-]{${PHIS_CDN_MINT_NONCE_LENGTH}}$`;

/** A host as part of a server's own names: what a variable, a log or a map may carry. */
function hostToken(host: string) {
  return host.replace(/[^A-Za-z0-9]/gu, "_");
}

/** Where the secret file and the Lua file lie by default, per format. */
export function defaultPhisCdnPrivateFiles(format: PhisCdnWebServerFormat, host: string) {
  if (format === "apache") {
    return { secretFile: `/etc/apache2/phis-cdn/${host}.secret`, luaFile: `/etc/apache2/phis-cdn/${host}.lua` };
  }
  return { secretFile: `/etc/nginx/phis-cdn/${host}.secret.conf`, luaFile: undefined };
}

/* ---------------------------------------------------------------------------------------------- */
/* nginx                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

/** The variable the nginx secret file defines and the vhost reads. */
export function phisCdnNginxSecretVariable(host: string) {
  return `phis_cdn_secret_${hostToken(host)}`;
}

/** The secret file of nginx: a `map` in the http context, so the vhost reads the secret as a variable. */
export function renderPhisCdnNginxSecretFile(host: string, secret: string) {
  if (!PHIS_CDN_SIGNING_SECRET_PATTERN.test(secret)) throw new Error("The CDN's signing secret is not 64 lowercase hex digits.");
  return [
    `# The signing secret of the CDN ${host}, written by phis. Keep it 0640 root:www-data; never print it.`,
    `map $host $${phisCdnNginxSecretVariable(host)} {`,
    `    default "${secret}";`,
    "}",
    "",
  ].join("\n");
}

/** The server block of the CDN's host: GET only, cached for good, never rendered, a proxy to the bucket. */
export function renderPhisCdnNginxConfig(input: PhisCdnHostInput) {
  // A map is http-wide, so its variable carries the host: two CDNs on one nginx must not clash.
  const token = hostToken(input.host);
  const cacheVariable = `phis_cdn_cache_${token}`;
  const hsts = input.tls ? ["        add_header Strict-Transport-Security \"max-age=31536000; includeSubDomains\" always;"] : [];
  const proxy = [
    "    location / {",
    "        limit_except GET { deny all; }",
    `        proxy_pass ${input.upstream};`,
    "        proxy_http_version 1.1;",
    "        # Garage serves the bucket named after the host it is asked for: always this host's, the public",
    "        # bucket, never one a visitor names in Host or in an absolute URI (the private bucket's alias).",
    `        proxy_set_header Host ${input.host};`,
    "        proxy_buffering off;",
    "        proxy_hide_header Cache-Control;",
    "        proxy_hide_header Content-Disposition;",
    "        # A key is written once, so its bytes never change; an answer without them may change.",
    `        add_header Cache-Control $${cacheVariable} always;`,
    "        # Downloaded, never rendered: a <video> or <img> still plays, a navigation saves the file.",
    "        add_header Content-Disposition \"attachment\" always;",
    "        add_header X-Content-Type-Options \"nosniff\" always;",
    ...hsts,
    "    }",
  ];
  const gated = input.private
    ? [
      "",
      "    # A Private file: only a minted address (cdn-deliver:v1) reaches the private bucket. The signature is",
      "    # base64url(md5(\"<e>|<uri>|<n> <secret>\")), uri the decoded path (phisCdnSignedPayload in @phis/contracts).",
      `    location ^~ ${PHIS_CDN_SIGNED_PATH_PREFIX} {`,
      "        limit_except GET { deny all; }",
      "        secure_link $arg_s,$arg_e;",
      `        secure_link_md5 "$arg_e${SEP}$uri${SEP}$arg_n $${phisCdnNginxSecretVariable(input.host)}";`,
      "        # The nonce is logged, never the signature: served bytes are reconciled with Core's grants.",
      `        set $phis_cdn_nonce_${token} $arg_n;`,
      "        # The nonce has its minted length, checked before the signature: what Core did not mint never",
      "        # reaches the digest.",
      `        if ($arg_n !~ "${NONCE_PATTERN}") { return 403; }`,
      "        # No signature or a wrong one: 403. Signed but expired: 410, and the client mints again.",
      "        if ($secure_link = \"\") { return 403; }",
      "        if ($secure_link = \"0\") { return 410; }",
      "        # Nor does the signature travel on to the storage.",
      "        set $args \"\";",
      `        access_log /var/log/nginx/${input.host}.private.log phis_cdn_private_${token};`,
      `        proxy_pass ${input.upstream}/;`,
      "        proxy_http_version 1.1;",
      `        proxy_set_header Host ${input.private.bucketHost};`,
      "        proxy_buffering off;",
      "        proxy_hide_header Cache-Control;",
      "        proxy_hide_header Content-Disposition;",
      "        add_header Cache-Control \"private, no-store\" always;",
      "        add_header Content-Disposition \"attachment\" always;",
      "        add_header X-Content-Type-Options \"nosniff\" always;",
      "        add_header Referrer-Policy \"no-referrer\" always;",
      ...hsts,
      "    }",
    ]
    : [];
  const acme = [
    "    location /.well-known/acme-challenge/ {",
    `        root ${PHI_ACME_WEBROOT};`,
    "    }",
  ];
  const lines = [
    `# The CDN of a phis Site, written by phis cdn nginx. Written whole each time: change the flags, not the file.`,
    "",
    ...(input.private
      ? [
        "# The signing secret of the private side, in a file of its own (phis cdn nginx --write, or --secret-file).",
        `include ${input.private.secretFile};`,
        "",
        `log_format phis_cdn_private_${token} '$remote_addr [$time_local] "$request_method $uri" n=$phis_cdn_nonce_${token} $status $body_bytes_sent';`,
        "",
      ]
      : []),
    "# Only a file is cached for good. A 404 must not outlive the publish that ends it.",
    `map $status $${cacheVariable} {`,
    "    200 \"public, max-age=31536000, immutable\";",
    "    206 \"public, max-age=31536000, immutable\";",
    "    304 \"public, max-age=31536000, immutable\";",
    "    default \"no-store\";",
    "}",
    "",
    "server {",
    "    listen 80;",
    "    listen [::]:80;",
    `    server_name ${input.host};`,
    "",
    ...acme,
    "",
    ...(input.tls ? ["    location / {", `        return 301 https://${input.host}$request_uri;`, "    }"] : [...proxy, ...gated]),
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
      ...proxy,
      ...gated,
      "}",
    );
  }
  return `${lines.join("\n")}\n`;
}

/* ---------------------------------------------------------------------------------------------- */
/* Apache                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

/** The modules the Apache file needs, in the order `a2enmod` takes them. */
export function requiredPhisCdnApacheModules(input: Pick<PhisCdnHostInput, "tls" | "private">) {
  return ["proxy", "proxy_http", "headers", ...(input.private ? ["lua"] : []), ...(input.tls ? ["ssl"] : [])];
}

/** The secret file of Apache: the secret alone on one line, which the Lua reads per request. */
export function renderPhisCdnApacheSecretFile(secret: string) {
  if (!PHIS_CDN_SIGNING_SECRET_PATTERN.test(secret)) throw new Error("The CDN's signing secret is not 64 lowercase hex digits.");
  return `${secret}\n`;
}

/**
 * The check of a minted address in Lua, for `LuaHookAccessChecker`: the contract's scheme as nginx's
 * `secure_link` applies it -- the signature first (403), then the expiry (410) -- with `r.uri`, the decoded
 * path, as nginx's `$uri`. Apache's own expressions hash to hex only, and the scheme's signature is base64url.
 */
export function renderPhisCdnApacheLua(input: { host: string; secretFile: string }) {
  return `-- The check of a minted address on the CDN ${input.host}, written by phis cdn nginx --format apache.
-- Written whole each time. The secret is not in this file: it is read from ${input.secretFile}.
-- Scheme (phisCdnSignedPayload in @phis/contracts): s = base64url(md5(e .. "${SEP}" .. uri .. "${SEP}" .. n .. " " .. secret)).

local SECRET_FILE = "${input.secretFile}"

function phis_cdn_check(r)
  local args = r:parseargs()
  local e, n, s = args["e"], args["n"], args["s"]
  if type(e) ~= "string" or type(n) ~= "string" or type(s) ~= "string" or not e:match("^%d+$") then
    return 403
  end
  -- The nonce has its minted length, checked first: what Core did not mint never reaches the digest.
  if #n ~= ${PHIS_CDN_MINT_NONCE_LENGTH} or not n:match("^[A-Za-z0-9_%-]+$") then
    return 403
  end
  -- The private log carries the nonce, never the signature (LogFormat %{phis_cdn_nonce}n).
  r.notes["phis_cdn_nonce"] = n
  local file = io.open(SECRET_FILE, "r")
  if not file then
    r:err("phis cdn: cannot read " .. SECRET_FILE)
    return 500
  end
  local secret = file:read("*l")
  file:close()
  local hex = r:md5(e .. "${SEP}" .. r.uri .. "${SEP}" .. n .. " " .. secret)
  local raw = hex:gsub("%x%x", function(pair) return string.char(tonumber(pair, 16)) end)
  local signature = r:base64_encode(raw):gsub("%+", "-"):gsub("/", "_"):gsub("=", "")
  if signature ~= s then
    return 403
  end
  if tonumber(e) < os.time() then
    return 410
  end
  -- The signature does not travel on to the storage.
  r.args = ""
  return apache2.DECLINED
end
`;
}

/** The virtual hosts of the CDN's host for Apache: what the nginx file does, with the Lua check on the private side. */
export function renderPhisCdnApacheConfig(input: PhisCdnHostInput) {
  const token = hostToken(input.host);
  const proxy = [
    "  ProxyRequests Off",
    "  # Garage serves the bucket named after the host it is asked for: the Host set in each Location below,",
    "  # never the visitor's (nor one from an absolute URI). It stays On: Off would send the upstream's address,",
    "  # which no RequestHeader replaces.",
    "  ProxyPreserveHost On",
    "  ProxyPass /.well-known/acme-challenge/ !",
    ...(input.private ? [`  ProxyPass ${PHIS_CDN_SIGNED_PATH_PREFIX} ${input.upstream}/`] : []),
    `  ProxyPass / ${input.upstream}/`,
    "",
    "  <Location \"/\">",
    "    # Always this host's bucket, the public one; the private side below sets its own after this.",
    `    RequestHeader set Host "${input.host}"`,
    "    <LimitExcept GET>",
    "      Require all denied",
    "    </LimitExcept>",
    "    # A key is written once, so its bytes never change; an answer without them may change.",
    "    Header unset Cache-Control",
    "    Header always set Cache-Control \"public, max-age=31536000, immutable\" \"expr=%{REQUEST_STATUS} in {'200', '206', '304'}\"",
    "    Header always set Cache-Control \"no-store\" \"expr=!(%{REQUEST_STATUS} in {'200', '206', '304'})\"",
    "    # Downloaded, never rendered: a <video> or <img> still plays, a navigation saves the file.",
    "    Header unset Content-Disposition",
    "    Header always set Content-Disposition \"attachment\"",
    "    Header always set X-Content-Type-Options \"nosniff\"",
    ...(input.tls ? ["    Header always set Strict-Transport-Security \"max-age=31536000; includeSubDomains\""] : []),
    "  </Location>",
    ...(input.private
      ? [
        "",
        "  # A Private file: only a minted address (cdn-deliver:v1) reaches the private bucket.",
        `  <Location "${PHIS_CDN_SIGNED_PATH_PREFIX}">`,
        `    LuaHookAccessChecker ${input.private.luaFile} phis_cdn_check early`,
        `    RequestHeader set Host "${input.private.bucketHost}"`,
        "    Header always set Cache-Control \"private, no-store\"",
        "    Header always set Referrer-Policy \"no-referrer\"",
        "  </Location>",
        "",
        "  # The nonce is logged, never the signature: served bytes are reconciled with Core's grants.",
        `  SetEnvIf Request_URI "^/\\.p/" phis_cdn_private`,
        `  LogFormat "%h %t \\"%m %U\\" n=%{phis_cdn_nonce}n %>s %B" phis_cdn_private_${token}`,
        `  CustomLog \${APACHE_LOG_DIR}/${input.host}.private.log phis_cdn_private_${token} env=phis_cdn_private`,
        `  CustomLog \${APACHE_LOG_DIR}/${input.host}.access.log combined env=!phis_cdn_private`,
      ]
      : []),
  ].join("\n");
  const head = `# The CDN of a phis Site, written by phis cdn nginx --format apache. Written whole each time: change the flags, not the file.
# Modules: a2enmod ${requiredPhisCdnApacheModules(input).join(" ")}${input.private ? `
# The private side needs ${input.private.luaFile} (printed beside this file) and its secret in ${input.private.secretFile}.` : ""}
`;
  const challenge = renderApacheAcmeChallenge("phis cdn tls");
  if (!input.tls) {
    return `${head}
<VirtualHost *:80>
  ServerName ${input.host}

${challenge}

${proxy}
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

${proxy}
</VirtualHost>
`;
}

/* ---------------------------------------------------------------------------------------------- */
/* Caddy                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

/**
 * Why Caddy is refused for a CDN with a private bucket, and what to do instead. Caddy has no `secure_link`
 * and no expression that hashes; checking the contract's MD5 needs a plugin built into Caddy (xcaddy) or a
 * check outside it.
 */
export const PHIS_CDN_CADDY_PRIVATE_REFUSAL = "Caddy cannot check a minted address: it has no secure_link and no expression that "
  + "computes the MD5 of the scheme (phisCdnSignedPayload), so it would serve the private bucket unchecked or not at all. "
  + "On this CDN host use --format nginx (nginx for Windows includes secure_link) or --format apache (Apache with mod_lua, "
  + "also on Windows). Caddy stays possible for a CDN without a private bucket.";

/** The site block of the CDN's host for Caddy: the public bucket only. */
export function renderPhisCdnCaddyConfig(input: PhisCdnHostInput) {
  if (input.private) throw new Error(PHIS_CDN_CADDY_PRIVATE_REFUSAL);
  const upstream = new URL(input.upstream);
  const address = upstream.host;
  const scheme = upstream.protocol === "https:" ? "https://" : "";
  return `# The CDN of a phis Site, written by phis cdn nginx --format caddy. Written whole each time: change the flags, not the file.
# A Caddyfile site block.${input.tls ? " Caddy obtains and renews the certificate itself and redirects port 80 to HTTPS." : ""}
${input.tls ? input.host : `http://${input.host}`} {
\t@write not method GET HEAD
\trespond @write 403

\treverse_proxy ${scheme}${address} {
\t\t# Garage serves the bucket named after the host it is asked for: always this one, never a visitor's.
\t\theader_up Host ${input.host}
\t\t# A key is written once, so its bytes never change; an answer without them may change.
\t\t@stored status 200 206 304
\t\thandle_response @stored {
\t\t\tcopy_response_headers {
\t\t\t\texclude Cache-Control Content-Disposition
\t\t\t}
\t\t\theader Cache-Control "public, max-age=31536000, immutable"
\t\t\tcopy_response
\t\t}
\t\thandle_response {
\t\t\tcopy_response_headers {
\t\t\t\texclude Cache-Control Content-Disposition
\t\t\t}
\t\t\theader Cache-Control "no-store"
\t\t\tcopy_response
\t\t}
\t}

\t# Downloaded, never rendered: a <video> or <img> still plays, a navigation saves the file.
\theader {
\t\tContent-Disposition "attachment"
\t\tX-Content-Type-Options "nosniff"${input.tls ? "\n\t\tStrict-Transport-Security \"max-age=31536000; includeSubDomains\"" : ""}
\t}
}
`;
}

/** The whole file a format renders for a host, and the Lua file Apache needs beside it. */
export function renderPhisCdnWebServer(format: PhisCdnWebServerFormat, input: PhisCdnHostInput) {
  if (format === "apache") {
    return {
      content: renderPhisCdnApacheConfig(input),
      companions: input.private?.luaFile
        ? [{ path: input.private.luaFile, content: renderPhisCdnApacheLua({ host: input.host, secretFile: input.private.secretFile }) }]
        : [],
    };
  }
  if (format === "caddy") return { content: renderPhisCdnCaddyConfig(input), companions: [] };
  return { content: renderPhisCdnNginxConfig(input), companions: [] };
}

/** The secret file in a format's syntax. Caddy has none: it is refused for the private side. */
export function renderPhisCdnSecretFile(format: PhisCdnWebServerFormat, host: string, secret: string) {
  if (format === "apache") return renderPhisCdnApacheSecretFile(secret);
  if (format === "nginx") return renderPhisCdnNginxSecretFile(host, secret);
  throw new Error(PHIS_CDN_CADDY_PRIVATE_REFUSAL);
}

/** The id of the web server's group where this host has one (`www-data` on Debian), so it may read a 0640 file. */
function readWebServerGroupId(): number | null {
  if (process.platform === "win32" || !existsSync("/etc/group")) return null;
  const line = readFileSync("/etc/group", "utf8").split("\n").find((entry) => entry.startsWith("www-data:"));
  const gid = line ? Number(line.split(":")[2]) : Number.NaN;
  return Number.isInteger(gid) ? gid : null;
}

/**
 * Writes a file the web server reads and nobody else should: 0640, written aside and renamed so a reload
 * never reads half of it, and given to the web server's group where phis runs as root.
 */
export function writePhisCdnServerFile(file: string, content: string, mode = 0o640) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode });
  const gid = typeof process.getuid === "function" && process.getuid() === 0 ? readWebServerGroupId() : null;
  if (gid !== null) {
    chownSync(temporary, 0, gid);
    chownSync(path.dirname(file), 0, gid);
  }
  renameSync(temporary, file);
  return { path: file, group: gid === null ? null : "www-data" };
}
