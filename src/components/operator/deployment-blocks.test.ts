import { describe, expect, it } from "vitest";

import { buildDeploymentBlocks } from "./deployment-blocks";

const site = { id: 3, key: "acme", name: "ACME", hostname: "www.acme.test" };
const labels = {
  dockerCompose: "compose",
  systemdUnit: "unit",
  customRuntime: "runtime",
  nginxConfig: "nginx",
  apacheConfig: "apache",
  caddyConfig: "caddy",
};
const settings = { basePort: 52000 };

const summary = (blocks: ReturnType<typeof buildDeploymentBlocks>) =>
  blocks.map((block) => `${block.title}${block.collapsed ? " (collapsed)" : ""}`);

describe("the deployment snippets of a Site", () => {
  it("offers every web server in every mode, the stage's first and the others collapsed", () => {
    const apache = { kind: "apache" as const, tls: false };
    expect(summary(buildDeploymentBlocks(site, "systemd", labels, settings, apache))).toEqual([
      "unit",
      "apache",
      "nginx (collapsed)",
      "caddy (collapsed)",
    ]);
    const nginx = { kind: "nginx" as const, tls: false };
    expect(summary(buildDeploymentBlocks(site, "docker", labels, settings, nginx))).toEqual([
      "compose",
      "nginx",
      "apache (collapsed)",
      "caddy (collapsed)",
    ]);
    const caddy = { kind: "caddy" as const, tls: false };
    expect(summary(buildDeploymentBlocks(site, "systemd", labels, settings, caddy))).toEqual([
      "unit",
      "caddy",
      "nginx (collapsed)",
      "apache (collapsed)",
    ]);
  });

  it("keeps all open, nginx first, when the web server is unknown", () => {
    const unknown = { kind: null, tls: false };
    expect(summary(buildDeploymentBlocks(site, "custom", labels, settings, unknown))).toEqual([
      "runtime",
      "nginx",
      "apache",
      "caddy",
    ]);
  });

  it("puts TLS only into the snippet of the server the record names", () => {
    const blocks = buildDeploymentBlocks(site, "systemd", labels, settings, { kind: "apache", tls: true });
    expect(blocks[1].code).toContain("<VirtualHost *:443>");
    expect(blocks[2].code).not.toContain("443");
    expect(blocks[3].code).toContain("http://www.acme.test {");
  });

  it("gives Caddy the host name alone as its address over TLS, so Caddy obtains the certificate", () => {
    const blocks = buildDeploymentBlocks(site, "systemd", labels, settings, { kind: "caddy", tls: true });
    expect(blocks[1].code).toContain("www.acme.test {");
    expect(blocks[1].code).not.toContain("http://www.acme.test");
    expect(blocks[1].code).toContain("keepalive 4s");
  });
});
