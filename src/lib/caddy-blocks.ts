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
  lines.push(
    `\treverse_proxy ${input.upstreams.join(" ")} {`,
    "\t\tlb_policy round_robin",
    "\t\ttransport http {",
    "\t\t\t# Idle connections closed below Node's keep-alive timeout of 5 s, so a POST never goes down one",
    "\t\t\t# Node has just closed (phis-host README.md, \"Web server in front of several instances\").",
    "\t\t\tkeepalive 4s",
    "\t\t}",
    "\t}",
    "}",
  );
  return `${lines.join("\n")}\n`;
}
