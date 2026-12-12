import { describe, expect, it } from "vitest";

import { parsePhisArgv } from "./argv.mts";
import { renderPhisApiNginxConfig } from "./api-host.mts";

const input = { site: "acme", host: "api.example.test", upstream: "http://127.0.0.1:53001", core: "http://127.0.0.1:5301", tls: false };

function locations(content: string) {
  return [...content.matchAll(/location ([^{]+?) \{/gu)].map((match) => match[1]);
}

describe("renderPhisApiNginxConfig", () => {
  it("publishes an allowlist of paths and answers 404 for the rest", () => {
    const content = renderPhisApiNginxConfig(input);
    expect(locations(content)).toEqual([
      "/.well-known/acme-challenge/", "/api/hooks/", "/api/addons/", "= /api/v1/tr", "= /api/v1/locales", "/",
    ]);
    expect(content).toContain("return 404;");
    expect(content).toContain("server_name api.example.test;");
    expect(content).not.toContain("listen 443");
  });

  it("sends the Site paths to the Site and the mirror doors to the Core", () => {
    const content = renderPhisApiNginxConfig(input);
    const block = (match: string) => content.split(`location ${match} {`)[1].split("\n    }")[0];
    expect(block("/api/hooks/")).toContain("proxy_pass http://127.0.0.1:53001;");
    expect(block("/api/addons/")).toContain("proxy_pass http://127.0.0.1:53001;");
    expect(block("= /api/v1/tr")).toContain("proxy_pass http://127.0.0.1:5301;");
    expect(block("= /api/v1/locales")).toContain("proxy_pass http://127.0.0.1:5301;");
    expect(block("/api/hooks/")).toContain("proxy_set_header X-Forwarded-Host $host;");
    expect(block("/api/hooks/")).toContain("proxy_set_header X-Forwarded-Proto $scheme;");
  });

  it("strips the internal headers and the caller's credentials in every proxied location", () => {
    const content = renderPhisApiNginxConfig(input);
    for (const header of ["Authorization", "x-phis-site-key", "x-phis-internal-token"]) {
      expect(content.split(`proxy_set_header ${header} "";`)).toHaveLength(5);
    }
    // x-phis-token is the mirror client's read token: stripped at the Site doors, passed at the mirror's.
    const block = (match: string) => content.split(`location ${match} {`)[1].split("\n    }")[0];
    expect(block("/api/hooks/")).toContain('proxy_set_header x-phis-token "";');
    expect(block("/api/addons/")).toContain('proxy_set_header x-phis-token "";');
    expect(block("= /api/v1/tr")).not.toContain("x-phis-token");
    expect(block("= /api/v1/locales")).not.toContain("x-phis-token");
    expect(content).not.toContain("proxy_cache");
    expect(content).not.toContain("add_header Cache-Control");
  });

  it("answers port 80 with the challenge and a redirect when TLS is on, and serves on 443", () => {
    const content = renderPhisApiNginxConfig({ ...input, tls: true });
    const [plain, secure] = content.split("listen 443 ssl;");
    expect(plain).toContain("return 301 https://$host$request_uri;");
    expect(plain).not.toContain("proxy_pass");
    expect(secure).toContain("/etc/letsencrypt/live/api.example.test/fullchain.pem");
    expect(secure).toContain("Strict-Transport-Security");
    expect(locations(secure)).toEqual(["/api/hooks/", "/api/addons/", "= /api/v1/tr", "= /api/v1/locales", "/"]);
  });
});

describe("phis api flags", () => {
  it("knows both commands and their flags", () => {
    const parsed = parsePhisArgv(["api", "nginx", "--site", "a", "--host", "api.example.test", "--upstream", "http://127.0.0.1:1", "--tls"]);
    expect(parsed.flags.get("host")).toBe("api.example.test");
    expect(parsed.flags.get("tls")).toBe(true);
  });
});
