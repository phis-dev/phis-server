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
   * A Site's `.next/static` on this host: `/_next/static/` is then served from disk, cached for good, with
   * `file_server { precompressed br gzip }` sending the `.br` or `.gz` copy `phis update` wrote beside each
   * file (Caddy sets `Vary` itself). The rest goes to the instances.
   */
  staticRoot?: string | null;
  /** The `Cache-Control` for the files under `staticRoot`. */
  staticCacheControl?: string;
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
  const proxy = [
    ...(input.compress ? ["encode zstd gzip"] : []),
    `reverse_proxy ${input.upstreams.join(" ")} {`,
    "\tlb_policy round_robin",
    ...(input.compress ? ["\theader_up -Accept-Encoding"] : []),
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
      "\t# Next's build files, from the release on disk with the compressed copies `phis update` wrote beside",
      "\t# them. All instances below must run the same release.",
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
