import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { getPhiAppRoot } from "../lib/app-paths.ts";
import { resolvePhisHostLayout } from "../lib/host-layout.ts";
import {
  commandExists,
  readPhiWinswStatus,
  reloadPhiWebServer,
  resolvePhiWindowsSystemCommand,
  resolvePhiWinswExecutable,
  runPhiCheckedCommand,
  runPhiProcess,
  type PhiCommandStep,
  type PhiProcessRunner,
} from "./service.mts";
import { planPhiWindowsCaddyAcls, resolvePhiWindowsServiceAccount } from "./windows-acl.mts";

/**
 * Caddy in front of phis, on Linux and on Windows.
 *
 * The file phis writes is a Caddyfile site block of its own, `Caddyfile.d\phis.caddyfile`, which the main
 * Caddyfile takes in with one `import` line; phis adds that line once and leaves the rest of the main file
 * alone. Caddy obtains and renews the certificate itself, so there is no certbot and no challenge directory.
 *
 * - Linux: Caddy as its Debian package lays it out, `/etc/caddy/Caddyfile` and the `caddy` unit, which
 *   `systemctl reload` makes read the files again.
 * - Windows: Caddy has no service of its own there, so phis runs it as one, `phis.caddy`, with WinSW and a
 *   virtual account of its own, as it runs a stage (service.mts). Its directory is
 *   `%ProgramData%\phis\caddy`: the main Caddyfile, `Caddyfile.d`, and Caddy's data -- the certificates and
 *   their keys -- under `data`, closed to all but SYSTEM, the Administrators and the account. caddy.exe
 *   is the operator's (`winget install CaddyServer.Caddy`, or `PHIS_CADDY_EXE`); the service runs that one.
 *   A running Caddy reads changed files on `caddy reload`, through its admin endpoint on the loopback.
 */

/** The environment variable that names caddy.exe on Windows; otherwise the one on the PATH. */
export const PHIS_CADDY_EXE_ENV = "PHIS_CADDY_EXE";

/** The Windows service that runs Caddy. A dot, which no stage name has, so it is never a stage's `phis-<stage>`. */
export const PHIS_CADDY_SERVICE = "phis.caddy";

export type PhiCaddyLayout = {
  /** The main Caddyfile, which imports `directory`. */
  main: string;
  directory: string;
  /** The server's own file. */
  site: string;
  /** Windows only: phis's Caddy directory, its data and configuration, the service and its logs. */
  windows: { root: string; data: string; config: string; service: string; logDirectory: string } | null;
};

export function resolvePhiCaddyLayout(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): PhiCaddyLayout {
  if (platform !== "win32") {
    return { main: "/etc/caddy/Caddyfile", directory: "/etc/caddy/Caddyfile.d", site: "/etc/caddy/Caddyfile.d/phis.caddyfile", windows: null };
  }
  const layout = resolvePhisHostLayout("win32", env);
  const root = path.win32.join(layout.dataRoot, "caddy");
  const directory = path.win32.join(root, "Caddyfile.d");
  return {
    main: path.win32.join(root, "Caddyfile"),
    directory,
    site: path.win32.join(directory, "phis.caddyfile"),
    windows: {
      root,
      data: path.win32.join(root, "data"),
      config: path.win32.join(root, "config"),
      service: path.win32.join(root, "service"),
      logDirectory: path.win32.join(layout.logRoot!, "caddy"),
    },
  };
}

/** The line that takes `Caddyfile.d` in. Forward slashes on Windows too: Caddy reads them, and a backslash is the Caddyfile's escape. */
export function renderPhiCaddyImport(layout: PhiCaddyLayout) {
  return `import ${layout.directory.replace(/\\/gu, "/")}/*.caddyfile`;
}

/** The main Caddyfile with the import line: as it was when the line is there, else with it appended. */
export function addPhiCaddyImport(content: string | null, layout: PhiCaddyLayout) {
  const line = renderPhiCaddyImport(layout);
  if (content !== null && content.split(/\r?\n/u).some((entry) => entry.trim() === line)) return null;
  const head = content === null
    ? "# Caddy's configuration, created by `phis proxy`. Each file in Caddyfile.d is one site.\n"
    : `${content}${content === "" || content.endsWith("\n") ? "" : "\n"}\n# Added by \`phis proxy\`: the site files in Caddyfile.d.\n`;
  return `${head}${line}\n`;
}

/** caddy.exe on Windows: `PHIS_CADDY_EXE`, else the first `caddy.exe` on the PATH; null for neither. */
export function resolvePhiCaddyExecutable(
  env: Record<string, string | undefined> = process.env,
  runner: PhiProcessRunner = runPhiProcess,
) {
  const configured = env[PHIS_CADDY_EXE_ENV]?.trim();
  if (configured) return existsSync(configured) ? path.win32.resolve(configured) : null;
  // `$PATH:` searches the PATH alone; a bare name is looked for in the current folder first.
  const found = runner(resolvePhiWindowsSystemCommand("where.exe", env), ["$PATH:caddy.exe"]);
  if (found.status !== 0) return null;
  return found.stdout.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? null;
}

/** Whether phis can run Caddy here: Debian's package on Linux; caddy.exe and the package's WinSW on Windows. */
export function isPhiCaddyInstalled(platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32") return existsSync("/etc/caddy") && commandExists("caddy");
  return resolvePhiCaddyExecutable() !== null && existsSync(resolvePhiWinswExecutable());
}

function caddyCommand(platform: NodeJS.Platform) {
  if (platform !== "win32") return "caddy";
  const executable = resolvePhiCaddyExecutable();
  if (!executable) {
    throw new Error(`caddy.exe is neither on the PATH nor named by ${PHIS_CADDY_EXE_ENV}: winget install CaddyServer.Caddy`);
  }
  return executable;
}

/** `caddy validate` of the main Caddyfile, which brings every imported file along. */
export function validatePhiCaddy(
  layout: PhiCaddyLayout,
  options: { platform?: NodeJS.Platform; runner?: PhiProcessRunner } = {},
) {
  const platform = options.platform ?? process.platform;
  return runPhiCheckedCommand(options.runner ?? runPhiProcess, caddyCommand(platform), [
    "validate", "--config", layout.main, "--adapter", "caddyfile",
  ]);
}

/**
 * The service definition for Caddy on Windows. Its data and configuration directories are phis's, through
 * the `XDG_*` variables Caddy reads on every system, rather than the profile of an account that has none.
 */
export function renderPhiCaddyWinswXml(input: { executable: string; layout: PhiCaddyLayout }) {
  const windows = input.layout.windows!;
  const account = resolvePhiWindowsServiceAccount(PHIS_CADDY_SERVICE);
  const escape = (value: string) => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
  return `<!--
  Written by \`phis proxy\`, and written again, as a whole, each time it writes Caddy's files.
  No double hyphen in here: an XML comment must not hold one, and WinSW refuses the file.
-->
<service>
  <id>${PHIS_CADDY_SERVICE}</id>
  <name>phis Caddy</name>
  <description>Caddy in front of phis (${escape(input.layout.main)})</description>
  <executable>${escape(input.executable)}</executable>
  <arguments>run --config "${escape(input.layout.main)}" --adapter caddyfile</arguments>
  <workingdirectory>${escape(windows.root)}</workingdirectory>
  <serviceaccount>
    <domain>${escape(account.domain)}</domain>
    <user>${escape(account.user)}</user>
  </serviceaccount>
  <env name="XDG_DATA_HOME" value="${escape(windows.data)}" />
  <env name="XDG_CONFIG_HOME" value="${escape(windows.config)}" />
  <startmode>Automatic</startmode>
  <stoptimeout>15 sec</stoptimeout>
  <onfailure action="restart" delay="5 sec" />
  <logpath>${escape(windows.logDirectory)}</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
`;
}

/**
 * Who listens on the given TCP ports, from `netstat -ano -p TCP` and its IPv6 counterpart: one entry per
 * port and process. On Windows port 80 is often HTTP.sys's (process 4, System) for IIS or another
 * URL reservation, and then no other program can listen there.
 */
export function findPhiPortListeners(
  runner: PhiProcessRunner,
  ports: readonly number[],
  env: Record<string, string | undefined> = process.env,
) {
  const found = new Map<string, { port: number; pid: number }>();
  for (const protocol of ["TCP", "TCPv6"]) {
    const result = runner(resolvePhiWindowsSystemCommand("netstat.exe", env), ["-ano", "-p", protocol]);
    for (const line of result.stdout.split(/\r?\n/u)) {
      // Recognised by the remote address no connection has (`0.0.0.0:0`, `[::]:0`), not by the state,
      // which netstat translates ("ABHÖREN" on a German Windows).
      const match = /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)\s*$/iu.exec(line);
      if (!match) continue;
      const port = Number(match[2]);
      const pid = Number(match[3]);
      if (ports.includes(port)) found.set(`${port}/${pid}`, { port, pid });
    }
  }
  return [...found.values()];
}

function describePhiProcess(runner: PhiProcessRunner, pid: number, env: Record<string, string | undefined>) {
  const result = runner(resolvePhiWindowsSystemCommand("tasklist.exe", env), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
  const name = /^"([^"]+)"/u.exec(result.stdout.trim())?.[1];
  return name ? `${name}, process ${pid}` : `process ${pid}`;
}

/** The firewall rule that lets the outside reach Caddy on 80 and 443, which certificates need too. */
export const PHIS_CADDY_FIREWALL_RULE = "phis Caddy (HTTP, HTTPS)";

export type PhiCaddyFileSystem = {
  exists(file: string): boolean;
  read(file: string): string;
  write(file: string, content: string): void;
  mkdir(directory: string): void;
  copy(from: string, to: string): void;
  sameFile(left: string, right: string): boolean;
};

const nodeFileSystem: PhiCaddyFileSystem = {
  exists: existsSync,
  read: (file) => readFileSync(file, "utf8"),
  write: (file, content) => writeFileSync(file, content, { mode: 0o644 }),
  mkdir: (directory) => void mkdirSync(directory, { recursive: true }),
  copy: copyFileSync,
  sameFile(left, right) {
    try {
      const a = statSync(left);
      const b = statSync(right);
      return a.size === b.size && a.mtimeMs <= b.mtimeMs;
    } catch {
      return false;
    }
  },
};

export type PhiCaddyApplyOptions = {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  runner?: PhiProcessRunner;
  fileSystem?: PhiCaddyFileSystem;
  /** caddy.exe and WinSW on Windows; resolved from the environment when left out. */
  caddyExecutable?: string;
  winswExecutable?: string;
};

/**
 * Writes the server's site file, adds the import to the main Caddyfile, checks the whole configuration and
 * makes Caddy read it: `systemctl reload-or-restart caddy` on Linux; on Windows the service installed and
 * started the first time, `caddy reload` while it runs. A configuration `caddy validate` refuses is not
 * loaded, and the running Caddy keeps what it had.
 */
export function applyPhiCaddyConfig(content: string, options: PhiCaddyApplyOptions = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const runner = options.runner ?? runPhiProcess;
  const fileSystem = options.fileSystem ?? nodeFileSystem;
  const layout = resolvePhiCaddyLayout(platform, env);
  const steps: PhiCommandStep[] = [];

  fileSystem.mkdir(layout.directory);
  fileSystem.write(layout.site, content);
  const main = addPhiCaddyImport(fileSystem.exists(layout.main) ? fileSystem.read(layout.main) : null, layout);
  if (main !== null) {
    fileSystem.write(layout.main, main);
    steps.push({ command: `${renderPhiCaddyImport(layout)} >> ${layout.main}`, ok: true, output: "" });
  }

  if (platform !== "win32") {
    steps.push(validatePhiCaddy(layout, { platform, runner }));
    steps.push(reloadPhiWebServer("caddy", "reload-or-restart", { platform, runner }));
    return { path: layout.site, layout, steps };
  }

  const windows = layout.windows!;
  const executable = options.caddyExecutable ?? caddyCommand(platform);
  const winsw = options.winswExecutable ?? resolvePhiWinswExecutable(env, getPhiAppRoot());
  for (const directory of [windows.data, windows.config, windows.service, windows.logDirectory]) fileSystem.mkdir(directory);
  steps.push(runPhiCheckedCommand(runner, executable, ["validate", "--config", layout.main, "--adapter", "caddyfile"]));

  const service = path.win32.join(windows.service, `${PHIS_CADDY_SERVICE}.exe`);
  fileSystem.write(path.win32.join(windows.service, `${PHIS_CADDY_SERVICE}.xml`), renderPhiCaddyWinswXml({ executable, layout }));
  const status = () => (fileSystem.exists(service)
    ? readPhiWinswStatus((({ stdout, stderr }) => `${stdout}${stderr}`)(runner(service, ["status"])))
    : { installed: false, active: false });
  const before = status();
  // A Caddy that cannot listen exits at once, and WinSW starts it again every few seconds: refused here,
  // naming who holds the port. A running phis.caddy holds them itself.
  if (!before.active) {
    const held = findPhiPortListeners(runner, [80, 443], env);
    if (held.length > 0) {
      const names = held.map(({ port, pid }) => `port ${port}: ${describePhiProcess(runner, pid, env)}`).join("; ");
      throw new Error(`Caddy needs ports 80 and 443, and another program listens there (${names}). `
        + "Process 4 (System) is HTTP.sys, for IIS (Stop-Service W3SVC) or another URL reservation "
        + "(netsh http show servicestate). Free the ports, then run this again.");
    }
  }
  if (!before.active && !fileSystem.sameFile(winsw, service)) fileSystem.copy(winsw, service);
  if (!before.installed) steps.push(runPhiCheckedCommand(runner, service, ["install"]));
  // After the install: Windows maps the account's SID only once the service exists (windows-acl.mts).
  steps.push(runPhiCheckedCommand(runner, resolvePhiWindowsSystemCommand("icacls.exe", env), planPhiWindowsCaddyAcls(windows.root, PHIS_CADDY_SERVICE)));
  steps.push(runPhiCheckedCommand(runner, resolvePhiWindowsSystemCommand("icacls.exe", env), planPhiWindowsCaddyAcls(windows.logDirectory, PHIS_CADDY_SERVICE)));
  // Replaced rather than added, so a second run leaves one rule; deleting a rule that is not there fails, harmlessly.
  const netsh = resolvePhiWindowsSystemCommand("netsh.exe", env);
  runner(netsh, ["advfirewall", "firewall", "delete", "rule", `name=${PHIS_CADDY_FIREWALL_RULE}`]);
  steps.push(runPhiCheckedCommand(runner, netsh, [
    "advfirewall", "firewall", "add", "rule", `name=${PHIS_CADDY_FIREWALL_RULE}`,
    "dir=in", "action=allow", "protocol=TCP", "localport=80,443", `program=${executable}`,
  ]));
  steps.push(before.active
    ? runPhiCheckedCommand(runner, executable, ["reload", "--config", layout.main, "--adapter", "caddyfile"])
    : runPhiCheckedCommand(runner, service, ["start"]));
  return { path: layout.site, layout, steps };
}

/**
 * Caddy told to read its files again after one was removed: the unit reloaded on Linux, `caddy reload` on
 * Windows while the service runs. Nothing on Windows when it does not.
 */
export function reloadPhiCaddy(options: { platform?: NodeJS.Platform; runner?: PhiProcessRunner } = {}) {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? runPhiProcess;
  const layout = resolvePhiCaddyLayout(platform);
  if (platform !== "win32") return reloadPhiWebServer("caddy", "reload", { platform, runner });
  const service = path.win32.join(layout.windows!.service, `${PHIS_CADDY_SERVICE}.exe`);
  const state = existsSync(service) ? readPhiWinswStatus((({ stdout, stderr }) => `${stdout}${stderr}`)(runner(service, ["status"]))) : null;
  if (!state?.active) return null;
  return runPhiCheckedCommand(runner, caddyCommand(platform), ["reload", "--config", layout.main, "--adapter", "caddyfile"]);
}
