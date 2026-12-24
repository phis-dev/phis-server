import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { getPhiAppRoot } from "../lib/app-paths.ts";
import { readMergedPhiConfigSync } from "../lib/config-files-cli.ts";
import { listPhiConfiguredDirectories } from "../lib/configured-directories.ts";
import { resolvePhisHostLayout } from "../lib/host-layout.ts";
import { planPhiWindowsStageAcls, planPhiWindowsStageClosing, resolvePhiWindowsServiceAccount } from "./windows-acl.mts";

/**
 * The stage's service, whatever runs it: systemd on Linux, a Windows service on Windows.
 *
 * `phis install` starts it and `phis stage remove` stops and removes it; neither should know which of the two
 * it is talking to. On Linux the unit is the package's (`debian/phis@.service`) and this only enables,
 * restarts, stops and disables it, exactly as the commands did before there was a second platform. On
 * Windows there is no package to bring a unit, so the service is defined here: WinSW, one executable that
 * runs any program as a service from an XML file beside it, is copied once per stage and given that file,
 * which names node, the server, the stage and the log directory the admin log reads
 * (`PHIS_ADMIN_LOG_FILES`, `src/lib/admin-logs.ts`).
 *
 * Every process goes through a `PhiProcessRunner`, so the tests watch what would run instead of running it.
 */

export type PhiProcessResult = { status: number | null; stdout: string; stderr: string; error?: Error };
export type PhiProcessRunner = (command: string, args: readonly string[]) => PhiProcessResult;

export const runPhiProcess: PhiProcessRunner = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
};

export type PhiCommandStep = { command: string; ok: boolean; output: string };

/**
 * A Windows program of the system, by its full path. These run from an elevated prompt, and Windows looks
 * for a bare name in the current folder first.
 */
export function resolvePhiWindowsSystemCommand(name: string, env: Record<string, string | undefined> = process.env) {
  const root = env.SystemRoot;
  if (!root) throw new Error(`SystemRoot is not set, so ${name} cannot be found in the Windows system directory.`);
  return path.win32.join(root, "System32", name);
}

/** Runs a command and throws with its output when it fails; the step says what ran. */
export function runPhiCheckedCommand(runner: PhiProcessRunner, command: string, args: readonly string[]): PhiCommandStep {
  const result = runner(command, args);
  const output = `${result.stdout}${result.stderr}`.trim();
  const step = { command: [command, ...args].join(" "), ok: result.status === 0, output };
  if (!step.ok) {
    throw new Error(`\`${step.command}\` failed${output ? `:\n${output}` : result.error ? `: ${result.error.message}` : "."}`);
  }
  return step;
}

export function runPhiSystemCommand(command: string, args: readonly string[]): PhiCommandStep {
  return runPhiCheckedCommand(runPhiProcess, command, args);
}

/** Whether a command is on the PATH: `command -v` through `sh`, on Windows `where`, which has no `sh`. */
export function commandExists(
  command: string,
  platform: NodeJS.Platform = process.platform,
  runner: PhiProcessRunner = runPhiProcess,
) {
  if (platform === "win32") {
    // `$PATH:` as in `resolvePhiCaddyExecutable`: not the current folder.
    return runner(resolvePhiWindowsSystemCommand("where.exe"), ["/q", `$PATH:${command}`]).status === 0;
  }
  return spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" }).status === 0;
}

/** The message a Linux-only step stops with on Windows, naming the step. */
export function describePhiLinuxOnly(what: string) {
  return `${what} is Linux-only for now; on Windows this step is not available.`;
}

/**
 * `prod` for the stage directory `<stages root>/prod`; null for any root that is not a stage of this host's
 * layout. On Linux the stages root is `/srv/phis/stages`, on Windows `%ProgramData%\phis\stages`, where a
 * path is compared without regard to case, as the file system does.
 */
export function resolvePhiStageNameFor(
  root: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
) {
  if (platform !== "win32") {
    const match = /^\/srv\/phis\/stages\/([a-z0-9_-]+)\/?$/u.exec(path.posix.resolve(root));
    return match ? match[1]! : null;
  }
  const resolved = path.win32.resolve(root);
  const stagesRoot = path.win32.resolve(resolvePhisHostLayout("win32", env).stagesRoot);
  const name = path.win32.basename(resolved);
  return path.win32.dirname(resolved).toLowerCase() === stagesRoot.toLowerCase() && /^[a-z0-9_-]+$/u.test(name)
    ? name
    : null;
}

/** The service a stage runs as: `phis@<stage>.service` under systemd, `phis-<stage>` as a Windows service. */
export function resolvePhiStageServiceName(stage: string, platform: NodeJS.Platform = process.platform) {
  return platform === "win32" ? `phis-${stage}` : `phis@${stage}.service`;
}

export type PhiStageServiceTarget = { stage: string; root: string; name: string };
export type PhiServiceState = { active: boolean; enabled: boolean };

export type PhiServiceManager = {
  kind: "systemd" | "winsw";
  /** Why this host cannot run the stage's service, or null when it can. */
  unavailableReason(): string | null;
  /**
   * The stage root made ready for its first secrets, before `phis install` writes any: on Windows its
   * `config` directory created and the root closed to SYSTEM and the Administrators. Absent for systemd,
   * where the Debian package creates the stage with its owners and modes.
   */
  prepareStage?(target: PhiStageServiceTarget): PhiCommandStep[];
  /** Enabled -- on Windows installed first -- and started, or restarted when it runs. */
  enableAndRestart(target: PhiStageServiceTarget): PhiCommandStep[];
  /** Stopped and disabled (on Windows uninstalled), with what there was to do. */
  stopAndDisable(target: PhiStageServiceTarget): PhiServiceState;
};

/** systemd: the package's unit, enabled and restarted, stopped and disabled. */
export function createPhiSystemdServiceManager(
  options: { runner?: PhiProcessRunner; hasSystemctl?: () => boolean; systemdRunning?: () => boolean } = {},
): PhiServiceManager {
  const runner = options.runner ?? runPhiProcess;
  const hasSystemctl = options.hasSystemctl ?? (() => commandExists("systemctl", "linux"));
  const systemdRunning = options.systemdRunning ?? (() => existsSync("/run/systemd/system"));
  return {
    kind: "systemd",
    unavailableReason: () => (hasSystemctl() ? null : "no systemctl on this host"),
    enableAndRestart: ({ name }) => [
      runPhiCheckedCommand(runner, "systemctl", ["enable", "-q", name]),
      runPhiCheckedCommand(runner, "systemctl", ["restart", name]),
    ],
    stopAndDisable({ name }) {
      // A host without systemd, or a unit that was never enabled, is no error.
      if (!systemdRunning()) return { active: false, enabled: false };
      const state = (verb: string) => runner("systemctl", ["--quiet", verb, name]).status === 0;
      const before = { active: state("is-active"), enabled: state("is-enabled") };
      if (before.active || before.enabled) {
        const result = runner("systemctl", ["disable", "--now", name]);
        if (result.status !== 0) {
          throw new Error(`systemctl disable --now ${name} failed: ${(result.stderr || result.stdout).trim()}`);
        }
      }
      return before;
    },
  };
}

/** The environment variable that names the WinSW executable; by default `winsw.exe` beside the server directory. */
export const PHIS_WINSW_EXE_ENV = "PHIS_WINSW_EXE";

export function resolvePhiWinswExecutable(
  env: Record<string, string | undefined> = process.env,
  appRoot = getPhiAppRoot(),
) {
  const configured = env[PHIS_WINSW_EXE_ENV]?.trim();
  return configured ? path.win32.resolve(configured) : path.win32.join(appRoot, "..", "winsw.exe");
}

export type PhiWinswServiceInput = {
  id: string;
  stage: string;
  stageRoot: string;
  appRoot: string;
  nodeExecutable: string;
  logDirectory: string;
};

function escapeXml(value: string) {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

/**
 * The service definition for one stage, the counterpart of `debian/phis@.service`.
 *
 * The stage's `.env` is read by node itself (`--env-file-if-exists`), as the unit's `EnvironmentFile=-`
 * does: the Server Actions key and the port stay in that one file, which is the stage's and not readable
 * through the service configuration, and a changed `.env` takes effect at the next restart. node gives a
 * variable already set the precedence over the file, so what is set here -- the values the unit sets with
 * `Environment=` -- holds. Logs roll by size into the stage's log directory, which the admin log reads.
 *
 * The service runs as its own virtual account, `NT SERVICE\<id>` (`windows-acl.mts`): WinSW 2 passes
 * `<domain>\<user>` and no password to the service manager, which is how a virtual account is named, and
 * `allowservicelogon` is left out -- the right to log on as a service is the virtual account's already,
 * and the account to grant it to does not exist before the service does. node's own directory leads the
 * PATH, so `npm` is the one shipped beside it; WinSW expands
 * `%PATH%` in the value.
 *
 * Not carried over: `ExecStop=phis instance drain`. A stop is Ctrl+C, then termination after the timeout;
 * the drain matters behind a load-balancing proxy, which `phis proxy` does not write on Windows.
 */
export function renderPhiWinswServiceXml(input: PhiWinswServiceInput) {
  const env: [string, string][] = [
    ["NODE_ENV", "production"],
    ["PHIS_ROOT", input.stageRoot],
    ["PHIS_APP_ROOT", input.appRoot],
    ["HOSTNAME", "127.0.0.1"],
    ["PHIS_ADMIN_LOG_FILES", input.logDirectory],
    ["PATH", `${path.win32.dirname(input.nodeExecutable)};%PATH%`],
  ];
  const account = resolvePhiWindowsServiceAccount(input.id);
  const envFile = path.win32.join(input.stageRoot, ".env");
  const server = path.win32.join(input.appRoot, "server.js");
  return `<!--
  Written by \`phis install\` for stage ${escapeXml(input.stage)}. Written again, as a whole, by the next
  \`phis install\`: change the stage's .env rather than this file.
-->
<service>
  <id>${escapeXml(input.id)}</id>
  <name>phis (${escapeXml(input.stage)})</name>
  <description>phis runtime, stage ${escapeXml(input.stage)} (${escapeXml(input.stageRoot)})</description>
  <executable>${escapeXml(input.nodeExecutable)}</executable>
  <arguments>--env-file-if-exists="${escapeXml(envFile)}" "${escapeXml(server)}"</arguments>
  <workingdirectory>${escapeXml(input.appRoot)}</workingdirectory>
  <serviceaccount>
    <domain>${escapeXml(account.domain)}</domain>
    <user>${escapeXml(account.user)}</user>
  </serviceaccount>
${env.map(([name, value]) => `  <env name="${name}" value="${escapeXml(value)}" />`).join("\n")}
  <startmode>Automatic</startmode>
  <stoptimeout>15 sec</stoptimeout>
  <onfailure action="restart" delay="5 sec" />
  <logpath>${escapeXml(input.logDirectory)}</logpath>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
`;
}

/**
 * The stage's `.env` as the Debian package's postinst leaves it: the port and the loopback address when the
 * file is missing, and a Server Actions key of the stage's own when it has none. An existing value is kept.
 */
export function ensurePhiStageEnvFile(stageRoot: string) {
  const file = path.join(stageRoot, ".env");
  const written: string[] = [];
  if (!existsSync(file)) {
    writeFileSync(file, "PORT=5301\nHOSTNAME=127.0.0.1\n", { mode: 0o600 });
    written.push("PORT", "HOSTNAME");
  }
  const content = readFileSync(file, "utf8");
  if (!/^NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=/mu.test(content)) {
    const separator = content === "" || content.endsWith("\n") ? "" : "\n";
    writeFileSync(file, `${content}${separator}NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
    written.push("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY");
  }
  return { path: file, written };
}

/** Where a stage's copy of WinSW and its definition live: `<stage>\service\<id>.exe` and `<id>.xml`. */
export function resolvePhiWinswServicePaths(stageRoot: string, id: string) {
  const directory = path.win32.join(stageRoot, "service");
  return { directory, executable: path.win32.join(directory, `${id}.exe`), xml: path.win32.join(directory, `${id}.xml`) };
}

/**
 * The WinSW state of a service from `<id>.exe status`: WinSW 2 answers `NonExistent`, `Started` or `Stopped`,
 * WinSW 3 `NonExistent`, `Active (running)` or `Inactive (stopped)`.
 */
export function readPhiWinswStatus(output: string): { installed: boolean; active: boolean } {
  if (/NonExistent/iu.test(output)) return { installed: false, active: false };
  return { installed: true, active: /\b(?:Started|Active|Running)\b/iu.test(output) && !/\bInactive\b/iu.test(output) };
}

/**
 * The stage's static configuration, as the Debian postinst links it: `config\phis-config.json` pointing at
 * the one the package ships, so an upgrade brings its defaults along. A link left dangling is replaced; a
 * stage's own file or link stays. A symbolic link needs the right to create one, which an elevated prompt
 * has; where it is refused all the same, the file is copied.
 */
export function ensurePhiStageStaticConfig(stageRoot: string, source: string) {
  const target = path.join(stageRoot, "config", "phis-config.json");
  let present = false;
  try {
    present = lstatSync(target).isSymbolicLink() ? existsSync(target) : true;
    if (!present) rmSync(target);
  } catch {
    // missing
  }
  if (present || !existsSync(source)) return { path: target, written: null };
  mkdirSync(path.dirname(target), { recursive: true });
  try {
    symlinkSync(source, target, "file");
    return { path: target, written: "link" as const };
  } catch {
    copyFileSync(source, target);
    return { path: target, written: "copy" as const };
  }
}

/**
 * The static configuration the Windows package ships, beside the server directory: the checked-in one
 * without the Linux paths, so that the media and Site roots fall back to `%ProgramData%\phis`
 * (`host-layout.ts`). `scripts/build-windows-package.mjs` writes it.
 */
export function resolvePhiWindowsStaticConfig(appRoot = getPhiAppRoot()) {
  return path.win32.join(appRoot, "..", "share", "phis-config.json");
}

/** The directories a stage's account writes beside its own: the media root, and the Site roots and npm's cache. */
export type PhiStageSharedDirectories = { media: string[]; shared: string[] };

/** The configured media and Site roots of a stage (`configured-directories.ts`) and npm's cache. */
export function readPhiStageSharedDirectories(
  stageRoot: string,
  env: Record<string, string | undefined> = process.env,
): PhiStageSharedDirectories {
  const directories = listPhiConfiguredDirectories(readMergedPhiConfigSync(stageRoot));
  return {
    media: directories.filter((directory) => directory.key === "media").map((directory) => directory.path),
    shared: [
      ...directories.filter((directory) => directory.key !== "media").map((directory) => directory.path),
      resolvePhisHostLayout("win32", env).npmCacheRoot,
    ],
  };
}

/**
 * Windows services through WinSW. The definition is written into the stage, WinSW copied beside it under the
 * service's name -- the name it finds its XML by, in WinSW 2 and 3 alike -- and then driven with its own
 * commands: `install`, `start`, `restart`, `stop`, `uninstall`. Installing and starting a service needs
 * an elevated prompt; WinSW's refusal says so.
 *
 * WinSW 2 has no `refresh`: an installed service reads its XML again at every start, which covers all of it
 * but what the service manager keeps -- of that, phis sets two with `sc.exe config` on a service already
 * installed: the account, for one installed before it ran as one, and the start type `auto`, for one an
 * uninstall of the MSI disabled (`windows/phis-services.ps1`). The stage root is closed to SYSTEM and the Administrators
 * before its `.env` is written; the account's access rules (`windows-acl.mts`) are applied after `install`,
 * once the account exists, and before the service starts.
 */
export function createPhiWinswServiceManager(options: {
  winswExecutable: string;
  appRoot: string;
  nodeExecutable: string;
  logRoot: string;
  runner?: PhiProcessRunner;
  fileSystem?: {
    exists(file: string): boolean;
    mkdir(directory: string): void;
    write(file: string, content: string): void;
    copy(from: string, to: string): void;
    sameFile(left: string, right: string): boolean;
  };
  ensureEnvFile?: (stageRoot: string) => unknown;
  ensureStaticConfig?: (stageRoot: string) => unknown;
  sharedDirectories?: (stageRoot: string) => PhiStageSharedDirectories;
}): PhiServiceManager {
  const runner = options.runner ?? runPhiProcess;
  const fileSystem = options.fileSystem ?? {
    exists: existsSync,
    mkdir: (directory: string) => mkdirSync(directory, { recursive: true }),
    write: (file: string, content: string) => writeFileSync(file, content, "utf8"),
    copy: copyFileSync,
    sameFile(left: string, right: string) {
      try {
        const a = statSync(left);
        const b = statSync(right);
        return a.size === b.size && a.mtimeMs <= b.mtimeMs;
      } catch {
        return false;
      }
    },
  };
  const ensureEnvFile = options.ensureEnvFile ?? ensurePhiStageEnvFile;
  const staticConfig = resolvePhiWindowsStaticConfig(options.appRoot);
  const ensureStaticConfig = options.ensureStaticConfig ?? ((root: string) => ensurePhiStageStaticConfig(root, staticConfig));
  const sharedDirectories = options.sharedDirectories ?? ((root: string) => readPhiStageSharedDirectories(root));
  const status = (executable: string) => {
    if (!fileSystem.exists(executable)) return { installed: false, active: false };
    const result = runner(executable, ["status"]);
    return readPhiWinswStatus(`${result.stdout}${result.stderr}`);
  };
  return {
    kind: "winsw",
    unavailableReason: () => (fileSystem.exists(options.winswExecutable)
      ? null
      : `WinSW is not at ${options.winswExecutable}; set ${PHIS_WINSW_EXE_ENV} to the WinSW executable`),
    prepareStage({ root }) {
      fileSystem.mkdir(path.win32.join(root, "config"));
      return [runPhiCheckedCommand(runner, resolvePhiWindowsSystemCommand("icacls.exe"), planPhiWindowsStageClosing(root))];
    },
    enableAndRestart({ stage, root, name }) {
      const paths = resolvePhiWinswServicePaths(root, name);
      fileSystem.mkdir(path.win32.join(root, "config"));
      // Before the secrets are written; if it fails, no `.env` is.
      const closing = runPhiCheckedCommand(runner, resolvePhiWindowsSystemCommand("icacls.exe"), planPhiWindowsStageClosing(root));
      ensureEnvFile(root);
      ensureStaticConfig(root);
      fileSystem.mkdir(paths.directory);
      const logDirectory = path.win32.join(options.logRoot, stage);
      fileSystem.mkdir(logDirectory);
      const shared = sharedDirectories(root);
      for (const directory of [...shared.media, ...shared.shared]) fileSystem.mkdir(directory);
      fileSystem.write(paths.xml, renderPhiWinswServiceXml({
        id: name,
        stage,
        stageRoot: root,
        appRoot: options.appRoot,
        nodeExecutable: options.nodeExecutable,
        logDirectory,
      }));
      const before = status(paths.executable);
      // A running service keeps the executable open; it is replaced only while nothing runs it.
      if (!before.active && !fileSystem.sameFile(options.winswExecutable, paths.executable)) {
        fileSystem.copy(options.winswExecutable, paths.executable);
      }
      const account = resolvePhiWindowsServiceAccount(name);
      const steps = [closing, before.installed
        ? runPhiCheckedCommand(runner, resolvePhiWindowsSystemCommand("sc.exe"), ["config", name, "obj=", `${account.domain}\\${account.user}`, "start=", "auto"])
        : runPhiCheckedCommand(runner, paths.executable, ["install"])];
      for (const args of planPhiWindowsStageAcls({
        serviceName: name,
        stageRoot: root,
        logDirectory,
        mediaDirectories: shared.media,
        sharedDirectories: shared.shared,
      })) {
        steps.push(runPhiCheckedCommand(runner, resolvePhiWindowsSystemCommand("icacls.exe"), args));
      }
      steps.push(runPhiCheckedCommand(runner, paths.executable, [before.active ? "restart" : "start"]));
      return steps;
    },
    stopAndDisable({ root, name }) {
      const paths = resolvePhiWinswServicePaths(root, name);
      const before = status(paths.executable);
      if (before.active) runPhiCheckedCommand(runner, paths.executable, ["stop"]);
      if (before.installed) runPhiCheckedCommand(runner, paths.executable, ["uninstall"]);
      return { active: before.active, enabled: before.installed };
    },
  };
}

/** The service manager of this host: WinSW on Windows, systemd everywhere else. */
export function resolvePhiServiceManager(platform: NodeJS.Platform = process.platform): PhiServiceManager {
  if (platform !== "win32") return createPhiSystemdServiceManager();
  const appRoot = getPhiAppRoot();
  return createPhiWinswServiceManager({
    winswExecutable: resolvePhiWinswExecutable(process.env, appRoot),
    appRoot,
    nodeExecutable: process.execPath,
    logRoot: resolvePhisHostLayout("win32", process.env).logRoot!,
  });
}

/**
 * The stage's service for a root, with its manager; null for a root that is not a stage of this host's layout.
 */
export function resolvePhiStageService(root: string, platform: NodeJS.Platform = process.platform) {
  const stage = resolvePhiStageNameFor(root, platform);
  if (!stage) return null;
  return {
    target: { stage, root: path.resolve(root), name: resolvePhiStageServiceName(stage, platform) },
    manager: resolvePhiServiceManager(platform),
  };
}

/**
 * The web server reloaded so it reads the configuration phis just wrote: `systemctl reload-or-restart`, or
 * `reload` where the server must already run. Only the Linux web servers are written by phis, so on Windows
 * this refuses rather than guesses at a service.
 */
export function reloadPhiWebServer(
  service: "apache2" | "nginx" | "caddy",
  mode: "reload" | "reload-or-restart",
  options: { platform?: NodeJS.Platform; runner?: PhiProcessRunner } = {},
): PhiCommandStep {
  if ((options.platform ?? process.platform) === "win32") {
    throw new Error(describePhiLinuxOnly(`Reloading ${service}`));
  }
  return runPhiCheckedCommand(options.runner ?? runPhiProcess, "systemctl", [mode, service]);
}
