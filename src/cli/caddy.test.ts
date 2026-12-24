import { describe, expect, it } from "vitest";

import {
  addPhiCaddyImport,
  applyPhiCaddyConfig,
  PHIS_CADDY_SERVICE,
  renderPhiCaddyImport,
  renderPhiCaddyWinswXml,
  resolvePhiCaddyExecutable,
  resolvePhiCaddyLayout,
  type PhiCaddyFileSystem,
} from "./caddy.mts";
import { renderPhiServerProxyConfig } from "./proxy.mts";
import type { PhiProcessResult, PhiProcessRunner } from "./service.mts";
import { resolvePhiWindowsServiceSid } from "./windows-acl.mts";

function fakeRunner(answers: Record<string, Partial<PhiProcessResult>> = {}) {
  const calls: string[] = [];
  const runner: PhiProcessRunner = (command, args) => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    const answer = Object.entries(answers).find(([prefix]) => line.startsWith(prefix))?.[1] ?? {};
    return { status: 0, stdout: "", stderr: "", ...answer };
  };
  return { calls, runner };
}

function fakeFileSystem(existing: Record<string, string> = {}) {
  const files = new Map(Object.entries(existing));
  const directories: string[] = [];
  const copies: string[] = [];
  const fileSystem: PhiCaddyFileSystem = {
    exists: (file) => files.has(file),
    read: (file) => files.get(file) ?? "",
    write: (file, content) => void files.set(file, content),
    mkdir: (directory) => void directories.push(directory),
    copy: (from, to) => {
      copies.push(`${from} -> ${to}`);
      files.set(to, "");
    },
    sameFile: () => false,
  };
  return { fileSystem, files, directories, copies };
}

const windowsEnv = { ProgramData: String.raw`C:\ProgramData`, SystemRoot: String.raw`C:\Windows` };
const system32 = (name: string) => String.raw`C:\Windows\System32` + `\\${name}.exe`;
const windows = resolvePhiCaddyLayout("win32", windowsEnv);

describe("Caddy's site file", () => {
  it("serves plain HTTP for http:// and lets Caddy take the certificate for the host name alone", () => {
    const http = renderPhiServerProxyConfig({ kind: "caddy", domain: "api.example.com", tls: false, ports: [5301, 5302] });
    expect(http).toContain("http://api.example.com {");
    expect(http).toContain("reverse_proxy 127.0.0.1:5301 127.0.0.1:5302 {");
    expect(http).toContain("keepalive 4s");
    expect(http).not.toContain("tls ");
    const tls = renderPhiServerProxyConfig({ kind: "caddy", domain: "api.example.com", tls: true, ports: [5301], email: "ops@example.com" });
    expect(tls).toMatch(/^api\.example\.com \{$/mu);
    expect(tls).toContain("\ttls ops@example.com");
    expect(tls).not.toContain("letsencrypt");
  });

  it("leaves the ACME email out for a name only Caddy's local authority can certify", () => {
    const local = renderPhiServerProxyConfig({ kind: "caddy", domain: "phis.localhost", tls: true, ports: [5301], email: "ops@example.com" });
    expect(local).toMatch(/^phis\.localhost \{$/mu);
    expect(local).not.toContain("\ttls ");
    for (const host of ["box.local", "api.corp.internal", "nas.home.arpa"]) {
      expect(renderPhiServerProxyConfig({ kind: "caddy", domain: host, tls: true, ports: [5301], email: "ops@example.com" })).not.toContain("\ttls ");
    }
    expect(renderPhiServerProxyConfig({ kind: "caddy", domain: "localhost.example.com", tls: true, ports: [5301], email: "ops@example.com" }))
      .toContain("\ttls ops@example.com");
  });

  it("is taken in by one import line, added once and with the rest of the main Caddyfile kept", () => {
    const linux = resolvePhiCaddyLayout("linux");
    expect(renderPhiCaddyImport(linux)).toBe("import /etc/caddy/Caddyfile.d/*.caddyfile");
    expect(renderPhiCaddyImport(windows)).toBe("import C:/ProgramData/phis/caddy/Caddyfile.d/*.caddyfile");
    const debian = ":80 {\n\troot * /usr/share/caddy\n\tfile_server\n}";
    const added = addPhiCaddyImport(debian, linux)!;
    expect(added.startsWith(`${debian}\n`)).toBe(true);
    expect(added.endsWith("import /etc/caddy/Caddyfile.d/*.caddyfile\n")).toBe(true);
    expect(addPhiCaddyImport(added, linux)).toBeNull();
    expect(addPhiCaddyImport(null, linux)).toContain("import /etc/caddy/Caddyfile.d/*.caddyfile");
  });
});

describe("Caddy on Linux", () => {
  it("writes the file and the import, validates, and reloads the unit", () => {
    const { calls, runner } = fakeRunner();
    const { fileSystem, files } = fakeFileSystem({ "/etc/caddy/Caddyfile": ":80 {\n}\n" });
    const result = applyPhiCaddyConfig("site\n", { platform: "linux", runner, fileSystem });
    expect(result.path).toBe("/etc/caddy/Caddyfile.d/phis.caddyfile");
    expect(files.get("/etc/caddy/Caddyfile.d/phis.caddyfile")).toBe("site\n");
    expect(files.get("/etc/caddy/Caddyfile")).toContain("import /etc/caddy/Caddyfile.d/*.caddyfile");
    expect(calls).toEqual([
      "caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile",
      "systemctl reload-or-restart caddy",
    ]);
  });

  it("does not reload a configuration Caddy refuses", () => {
    const { calls, runner } = fakeRunner({ "caddy validate": { status: 1, stderr: "Error: adapting config" } });
    const { fileSystem } = fakeFileSystem();
    expect(() => applyPhiCaddyConfig("site\n", { platform: "linux", runner, fileSystem })).toThrow(/adapting config/u);
    expect(calls.some((call) => call.startsWith("systemctl"))).toBe(false);
  });
});

describe("Caddy on Windows", () => {
  const caddy = String.raw`C:\Program Files\Caddy\caddy.exe`;
  const winsw = String.raw`C:\Program Files\phis\winsw.exe`;
  const service = `${windows.windows!.service}\\${PHIS_CADDY_SERVICE}.exe`;
  const sid = `*${resolvePhiWindowsServiceSid(PHIS_CADDY_SERVICE)}`;

  it("runs Caddy as a service of its own, with its data in phis's directory, as its own account", () => {
    const xml = renderPhiCaddyWinswXml({ executable: caddy, layout: windows });
    expect(xml).toContain(`<id>${PHIS_CADDY_SERVICE}</id>`);
    expect(xml).toContain(String.raw`run --config "C:\ProgramData\phis\caddy\Caddyfile" --adapter caddyfile`);
    expect(xml).toContain(String.raw`<env name="XDG_DATA_HOME" value="C:\ProgramData\phis\caddy\data" />`);
    expect(xml).toContain("<user>phis.caddy</user>");
    // WinSW loads it as XML, which refuses `--` inside a comment.
    for (const comment of xml.match(/<!--([\s\S]*?)-->/gu) ?? []) expect(comment.slice(4, -3)).not.toContain("--");
  });

  it("installs, closes the directory to all but the account, opens 80 and 443, and starts it the first time", () => {
    const { calls, runner } = fakeRunner();
    const { fileSystem, files, copies } = fakeFileSystem();
    applyPhiCaddyConfig("site\n", { platform: "win32", env: windowsEnv, runner, fileSystem, caddyExecutable: caddy, winswExecutable: winsw });
    expect(files.get(windows.site)).toBe("site\n");
    expect(files.get(windows.main)).toContain("import C:/ProgramData/phis/caddy/Caddyfile.d/*.caddyfile");
    expect(copies).toEqual([`${winsw} -> ${service}`]);
    expect(calls).toEqual([
      `${caddy} validate --config ${windows.main} --adapter caddyfile`,
      `${system32("netstat")} -ano -p TCP`,
      `${system32("netstat")} -ano -p TCPv6`,
      `${service} install`,
      `${system32("icacls")} ${windows.windows!.root} /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F /grant:r ${sid}:(OI)(CI)M`,
      `${system32("icacls")} ${windows.windows!.logDirectory} /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F /grant:r ${sid}:(OI)(CI)M`,
      `${system32("netsh")} advfirewall firewall delete rule name=phis Caddy (HTTP, HTTPS)`,
      `${system32("netsh")} advfirewall firewall add rule name=phis Caddy (HTTP, HTTPS) dir=in action=allow protocol=TCP localport=80,443 program=${caddy}`,
      `${service} start`,
    ]);
  });

  it("looks for caddy.exe on the PATH alone, not in the current folder", () => {
    const where = `${system32("where")} $PATH:caddy.exe`;
    const { calls, runner } = fakeRunner({ [where]: { stdout: `${caddy}\r\n` } });
    expect(resolvePhiCaddyExecutable(windowsEnv, runner)).toBe(caddy);
    expect(calls).toEqual([where]);
  });

  it("refuses to install Caddy where another program listens on 80 or 443, and names it", () => {
    const netstat = [
      "Active Connections",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    0.0.0.0:80             0.0.0.0:0              LISTENING       4",
      "  TCP    0.0.0.0:5301           0.0.0.0:0              LISTENING       6784",
      "  TCP    [::]:443               [::]:0                 ABHÖREN         4",
      "  TCP    10.0.0.5:52100         93.184.216.34:80       ESTABLISHED     900",
    ].join("\r\n");
    const { calls, runner } = fakeRunner({
      [`${system32("netstat")} -ano -p TCP`]: { stdout: netstat },
      [system32("tasklist")]: { stdout: '"System","4","Services","0","144 K"\r\n' },
    });
    const { fileSystem } = fakeFileSystem();
    expect(() => applyPhiCaddyConfig("site\n", { platform: "win32", env: windowsEnv, runner, fileSystem, caddyExecutable: caddy, winswExecutable: winsw }))
      .toThrow(/port 80: System, process 4; port 443: System, process 4\)/u);
    expect(calls).not.toContain(`${service} install`);
  });

  it("has a running Caddy read the files again, leaving its executable alone", () => {
    const { calls, runner } = fakeRunner({ [`${service} status`]: { stdout: "Started" } });
    const { fileSystem, copies } = fakeFileSystem({ [service]: "", [windows.main]: `${renderPhiCaddyImport(windows)}\n` });
    applyPhiCaddyConfig("site\n", { platform: "win32", env: windowsEnv, runner, fileSystem, caddyExecutable: caddy, winswExecutable: winsw });
    expect(copies).toEqual([]);
    expect(calls).not.toContain(`${service} install`);
    expect(calls.at(-1)).toBe(`${caddy} reload --config ${windows.main} --adapter caddyfile`);
  });
});
