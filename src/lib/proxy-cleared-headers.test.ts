import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { renderPhisApiApacheConfig, renderPhisApiNginxConfig } from "@/cli/api-host.mts";
import { renderPhiServerProxyConfig } from "@/cli/proxy.mts";
import { renderPhisTransportApacheConfig } from "@/cli/transport-host.mts";
import { PHIS_PUBLIC_PROXY_HEADER, PHIS_PROXY_CLEARED_HEADERS, PHIS_SITE_PROXY_CLEARED_HEADERS } from "./proxy-cleared-headers.ts";
import { buildApacheConfig, buildCaddyConfig, buildNginxConfig, type SiteDeploymentRecord } from "./site-deployment-config.ts";

/*
 * Every web server configuration Core ships or writes for a public name empties the three headers only a
 * Site's process or the transport host may set; a Site's own name empties the Site key as well. The transport
 * host is the one exception: Sites send the token and the relay key through it, and it overwrites the address.
 */

const cleared = (content: string, header: string) =>
  content.includes(`proxy_set_header ${header} "";`) ||
  content.includes(`RequestHeader unset ${header}`) ||
  content.includes(`header_up -${header}`);

const api = { site: "alpha", host: "api.example.com", upstream: "http://127.0.0.1:4000", core: "http://127.0.0.1:5301" };

const templates: [string, string][] = [
  ...["debian/phis.nginx.conf", "debian/phis.apache2.conf"].map((file): [string, string] => [file, readFileSync(file, "utf8")]),
  ...(["nginx", "apache", "caddy"] as const).flatMap((kind) => [false, true].map((tls): [string, string] => [
    `phis proxy ${kind}${tls ? " tls" : ""}`,
    renderPhiServerProxyConfig({ kind, domain: "api.example.com", tls, ports: [5301] }),
  ])),
  ...[false, true].flatMap((tls): [string, string][] => [
    [`phis api nginx${tls ? " tls" : ""}`, renderPhisApiNginxConfig({ ...api, tls })],
    [`phis api apache${tls ? " tls" : ""}`, renderPhisApiApacheConfig({ ...api, tls })],
  ]),
];

const site: SiteDeploymentRecord = { id: 7, key: "acme", name: "ACME", hostname: "www.acme.test" };
const siteTemplates: [string, string][] = [false, true].flatMap((tls): [string, string][] => [
  [`site nginx${tls ? " tls" : ""}`, buildNginxConfig(site, { basePort: 52000 }, { tls })],
  [`site apache${tls ? " tls" : ""}`, buildApacheConfig(site, { basePort: 52000 }, { tls })],
  [`site caddy${tls ? " tls" : ""}`, buildCaddyConfig(site, { basePort: 52000 }, { tls })],
]);

describe("public web server configurations", () => {
  it.each(templates)("%s empties the transport headers", (_name, content) => {
    for (const header of PHIS_PROXY_CLEARED_HEADERS) expect(cleared(content, header), header).toBe(true);
  });

  it.each(siteTemplates)("%s empties them and the Site key", (_name, content) => {
    for (const header of PHIS_SITE_PROXY_CLEARED_HEADERS) expect(cleared(content, header), header).toBe(true);
  });

  const marks = (content: string) =>
    content.includes(`proxy_set_header ${PHIS_PUBLIC_PROXY_HEADER} 1;`) ||
    content.includes(`RequestHeader set ${PHIS_PUBLIC_PROXY_HEADER} "1"`) ||
    content.includes(`header_up ${PHIS_PUBLIC_PROXY_HEADER} 1`);

  // Every one of these forwards a public name to Core.
  it.each(templates)("%s marks what reaches Core as public", (_name, content) => {
    expect(marks(content)).toBe(true);
    // Apache would drop the mark where a client names it in `Connection:`.
    if (content.includes("RequestHeader set x-phis-public-proxy")) expect(content).toContain("RequestHeader unset Connection");
  });

  it("keeps a client from naming the transport header in Connection on the Apache transport host", () => {
    const content = renderPhisTransportApacheConfig({ host: "core.example.com", allow: [], tls: true, core: "http://127.0.0.1:5301" });
    expect(content).toContain("\n  RequestHeader unset Connection\n");
  });
});
