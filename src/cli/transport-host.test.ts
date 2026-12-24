import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { readPhisMemberTokenScopes } from "./member-tokens.mts";
import { formatPhiStageOrigin, readPhiStageListen, renderPhiServerProxyConfig } from "./proxy.mts";
import {
  assertPhisTransportAllow,
  readPhisTransportOrigin,
  renderPhisTransportApacheConfig,
  renderPhisTransportCaddyConfig,
  renderPhisTransportNginxConfig,
} from "./transport-host.mts";

const input = { host: "core.example.net", allow: ["203.0.113.10", "2001:db8::/64"], tls: true, core: "http://127.0.0.1:5301" };

describe("the transport host files", () => {
  it.each([
    ["nginx", renderPhisTransportNginxConfig],
    ["apache", renderPhisTransportApacheConfig],
    ["caddy", renderPhisTransportCaddyConfig],
  ] as const)("writes the %s file", (_name, render) => {
    expect(render(input)).toMatchSnapshot();
    // Plain HTTP carries no key to Core.
    const plain = render({ ...input, tls: false });
    expect(plain).not.toContain("127.0.0.1:5301");
  });

  it("takes addresses and ranges for --allow, nothing else", () => {
    expect(assertPhisTransportAllow(input.allow)).toEqual(input.allow);
    for (const bad of ["web2.example.net", "203.0.113.10/33", "203.0.113.10; deny none", "1.2.3.4/8/8"]) {
      expect(() => assertPhisTransportAllow([bad]), bad).toThrow(/not an address/u);
    }
  });
});

describe("where the stage listens", () => {
  it("is the loopback's 5301 unless the stage's .env says otherwise", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "phis-listen-"));
    try {
      expect(readPhiStageListen(root)).toEqual({ host: "127.0.0.1", port: 5301 });
      await writeFile(path.join(root, ".env"), "PORT=5400\nHOSTNAME=10.8.0.1\n");
      expect(readPhiStageListen(root)).toEqual({ host: "10.8.0.1", port: 5400 });
      await writeFile(path.join(root, ".env"), "HOSTNAME=0.0.0.0\n");
      expect(readPhiStageListen(root)).toEqual({ host: "127.0.0.1", port: 5301 });
      expect(formatPhiStageOrigin({ host: "::1", port: 5301 })).toBe("http://[::1]:5301");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is where the server's proxy sends, with Core's own headers cleared", () => {
    for (const kind of ["nginx", "apache", "caddy"] as const) {
      const text = renderPhiServerProxyConfig({ kind, domain: "api.example.com", tls: false, ports: [5301], host: "10.8.0.1" });
      expect(text).toContain("10.8.0.1:5301");
      for (const header of ["x-phis-member-token", "x-phis-transport-address", "x-phis-relay-token"]) {
        expect(text, `${kind} ${header}`).toContain(header);
      }
      // Marked as Core's public name, where no Site key is taken.
      expect(text).toContain("x-phis-public-proxy");
      // The key itself arrives, so that Core can say why it refuses it.
      expect(text).not.toContain("x-phis-token");
    }
  });
});

describe("where `phis transport` sends", () => {
  it("is the configured transport port on the address the stage listens on, and nothing without one", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "phis-transport-"));
    const runtime = path.join(root, "config", "phis-runtime.json");
    const write = (api: object) => writeFile(runtime, JSON.stringify({ api }));
    try {
      await mkdir(path.join(root, "config"));
      await write({});
      expect(() => readPhisTransportOrigin(root)).toThrow(/api\.transportPort is not set/u);
      for (const bad of [80, 70_000, 5311.5, "5311"]) {
        await write({ transportPort: bad });
        expect(() => readPhisTransportOrigin(root), String(bad)).toThrow(/integer from 1024 to 65535/u);
      }
      await write({ transportPort: 5301 });
      expect(() => readPhisTransportOrigin(root)).toThrow(/port the instance serves on/u);
      await write({ transportPort: 5311 });
      await writeFile(path.join(root, ".env"), "HOSTNAME=10.8.0.1\n");
      expect(readPhisTransportOrigin(root)).toBe("http://127.0.0.1:5311");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("--scope", () => {
  it("reads the scope names strictly", () => {
    expect(readPhisMemberTokenScopes("read, structure,publish")).toBe(1 | 4 | 8);
    expect(() => readPhisMemberTokenScopes("read,everything")).toThrow(/Unknown scope/u);
    expect(() => readPhisMemberTokenScopes("")).toThrow(/at least one/u);
  });
});
