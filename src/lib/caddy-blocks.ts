/**
 * A Caddyfile site block in front of phis or a Site, shared by `phis proxy` (src/cli/proxy.mts) and a Site's
 * snippet (site-deployment-config.ts). Pure strings: the operator's Sites panel renders these in the browser.
 *
 * Caddy needs less than nginx and Apache here. It passes the original `Host`, port included, which the form
 * relay compares with the browser's Referer; it sets `X-Forwarded-Proto` from the scheme the request came in
 * on; it proxies WebSocket upgrades; and with a host name as the site address it obtains and renews the
 * certificate itself and redirects port 80 to HTTPS (automatic HTTPS). `http://<host>` serves plain HTTP
 * and asks for no certificate.
 */

export type PhiCaddySiteInput = {
  host: string;
  tls: boolean;
  /** `host:port` of each instance, balanced in turn. */
  upstreams: readonly string[];
  /** The ACME account's email, as the site's `tls` directive; none is fine for Let's Encrypt. */
  email?: string | null;
  /** The largest request body, in Caddy's units (`2GB`); none leaves Caddy's default, no limit. */
  maxBodySize?: string | null;
  /**
   * A Site's: compress the proxied answers with `encode zstd gzip` (Caddy has no Brotli encoder; zstd is what
   * it offers the browsers that read it). The browser's `Accept-Encoding` is not passed on and the transport
   * asks for no encoding of its own, so the Site answers uncompressed and `encode` is what compresses.
   */
  compress?: boolean;
  /**
   * A Site's static pool on this host (`_next/static` in it): `/_next/static/` is then served from disk,
   * cached for good, with `file_server { precompressed br gzip }` sending the `.br` or `.gz` copy
   * `phis-site update` wrote beside each file (Caddy sets `Vary` itself). The rest goes to the instances.
   */
  staticRoot?: string | null;
  /** The `Cache-Control` for the files under `staticRoot`. */
  staticCacheControl?: string;
  /**
   * A path each upstream answers 200 on while it takes requests (a Site's `/api/site/ready`): Caddy asks
   * every few seconds and sends nothing to an upstream that answers otherwise.
   */
  healthUri?: string | null;
  /**
   * `lb_try_duration`: how long Caddy keeps choosing another upstream for a request whose upstream it could
   * not reach (dial errors, for every method; nothing was sent), so an instance that stops or restarts
   * loses no request while another one answers.
   */
  tryDuration?: string | null;
  /** Request headers removed before the upstream sees them (`proxy-cleared-headers.ts`). */
  clearedHeaders?: readonly string[];
  /** Request headers written over whatever arrived, name and value. */
  setHeaders?: readonly (readonly [string, string])[];
  /** A path answered only to this host (403 to everyone else), with the comment that says why. */
  localOnly?: { path: string; note: readonly string[] } | null;
};

/**
 * Names no public authority issues for, which Caddy serves from its own local authority instead. The
 * ACME email is left out for them: a site's `tls <email>` asks for ACME explicitly, and Caddy would then
 * retry a certificate it can never get.
 */
export function isPhiCaddyInternalHost(host: string) {
  return /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/iu.test(host);
}

export function renderCaddySiteBlock(input: PhiCaddySiteInput) {
  const lines = [`${input.tls ? input.host : `http://${input.host}`} {`];
  if (input.tls && input.email && !isPhiCaddyInternalHost(input.host)) lines.push(`\ttls ${input.email}`);
  if (input.maxBodySize) {
    lines.push("\trequest_body {", `\t\tmax_size ${input.maxBodySize}`, "\t}");
  }
  if (input.localOnly) {
    lines.push(
      ...input.localOnly.note.map((line) => `\t# ${line}`),
      "\t@phis_local_only {",
      `\t\tpath ${input.localOnly.path}`,
      "\t\tnot remote_ip 127.0.0.1 ::1",
      "\t}",
    );
  }
  const proxy = [
    ...(input.localOnly ? ["respond @phis_local_only 403"] : []),
    ...(input.compress ? ["encode zstd gzip"] : []),
    `reverse_proxy ${input.upstreams.join(" ")} {`,
    "\tlb_policy round_robin",
    ...(input.tryDuration ? [`\tlb_try_duration ${input.tryDuration}`] : []),
    ...(input.healthUri ? [`\thealth_uri ${input.healthUri}`, "\thealth_interval 5s", "\thealth_status 2xx"] : []),
    ...(input.compress ? ["\theader_up -Accept-Encoding"] : []),
    ...(input.clearedHeaders ?? []).map((header) => `\theader_up -${header}`),
    ...(input.setHeaders ?? []).map(([header, value]) => `\theader_up ${header} ${value}`),
    "\ttransport http {",
    ...(input.compress ? ["\t\tcompression off"] : []),
    "\t\t# Idle connections closed below Node's keep-alive timeout of 5 s, so a POST never goes down one",
    "\t\t# Node has just closed (phis-host README.md, \"Web server in front of several instances\").",
    "\t\tkeepalive 4s",
    "\t}",
    "}",
  ];
  if (input.staticRoot) {
    lines.push(
      "\t# Next's build files, from the static pool with the compressed copies `phis-site update` wrote beside",
      "\t# them: the files of the last releases side by side, so the instances below may run different ones.",
      "\thandle_path /_next/static/* {",
      `\t\troot * ${input.staticRoot}`,
      ...(input.staticCacheControl ? [`\t\theader Cache-Control "${input.staticCacheControl}"`] : []),
      "\t\tfile_server {",
      "\t\t\tprecompressed br gzip",
      "\t\t}",
      "\t}",
      "\thandle {",
      ...proxy.map((line) => `\t\t${line}`),
      "\t}",
    );
  } else {
    lines.push(...proxy.map((line) => `\t${line}`));
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}
