import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolvePhisHostLayout } from "../lib/host-layout.ts";
import { resolvePhiStageUnit } from "./proxy.mts";
import {
  createPhiSystemdServiceManager,
  createPhiWinswServiceManager,
  ensurePhiStageEnvFile,
  ensurePhiStageStaticConfig,
  readPhiWinswStatus,
  reloadPhiWebServer,
  renderPhiWinswServiceXml,
  resolvePhiStageNameFor,
  resolvePhiWindowsStaticConfig,
  resolvePhiWinswExecutable,
  type PhiProcessResult,
  type PhiProcessRunner,
  resolvePhiWindowsSystemCommand,
  commandExists,
} from "./service.mts";
import { planPhiWindowsStageAcls, planPhiWindowsStageClosing, resolvePhiWindowsServiceSid } from "./windows-acl.mts";

/** A runner that records every call and answers from a table, by the command line. */
function fakeRunner(answers: Record<string, Partial<PhiProcessResult>> = {}) {
  const calls: string[] = [];
  const runner: PhiProcessRunner = (command, args) => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    return { status: 0, stdout: "", stderr: "", ...answers[line] };
  };
  return { calls, runner };
}

const PROGRAM_DATA = { ProgramData: "C:\\ProgramData" };

describe("the host layout", () => {
  it("stays under /srv/phis on Linux", () => {
    expect(resolvePhisHostLayout("linux", {})).toEqual({
      dataRoot: "/srv/phis",
      stagesRoot: "/srv/phis/stages",
      mediaRoot: "/srv/phis/media",
      siteSourceRoot: "/srv/phis/sites",
      logRoot: null,
      npmCacheRoot: "/var/cache/phis-npm",
    });
  });

  it("moves to ProgramData on Windows", () => {
    expect(resolvePhisHostLayout("win32", { ProgramData: "D:\\Data\\" })).toEqual({
      dataRoot: "D:\\Data\\phis",
      stagesRoot: "D:\\Data\\phis\\stages",
      mediaRoot: "D:\\Data\\phis\\media",
      siteSourceRoot: "D:\\Data\\phis\\sites",
      logRoot: "D:\\Data\\phis\\logs",
      npmCacheRoot: "D:\\Data\\phis\\npm-cache",
    });
    expect(resolvePhisHostLayout("win32", {}).dataRoot).toBe("C:\\ProgramData\\phis");
  });
});

describe("a stage and its service", () => {
  it("names the systemd unit of a stage under /srv/phis/stages", () => {
    expect(resolvePhiStageNameFor("/srv/phis/stages/prod", "linux")).toBe("prod");
    expect(resolvePhiStageUnit("/srv/phis/stages/prod", "linux")).toBe("phis@prod.service");
    expect(resolvePhiStageUnit("/opt/elsewhere", "linux")).toBeNull();
  });

  it("names the Windows service of a stage under ProgramData, whatever the case", () => {
    expect(resolvePhiStageNameFor("C:\\ProgramData\\phis\\stages\\prod", "win32", PROGRAM_DATA)).toBe("prod");
    expect(resolvePhiStageNameFor("c:\\programdata\\PHIS\\stages\\dev\\", "win32", PROGRAM_DATA)).toBe("dev");
    expect(resolvePhiStageNameFor("C:\\ProgramData\\phis\\stages", "win32", PROGRAM_DATA)).toBeNull();
    expect(resolvePhiStageNameFor("C:\\ProgramData\\phis\\stages\\Prod Stage", "win32", PROGRAM_DATA)).toBeNull();
    expect(resolvePhiStageNameFor("/srv/phis/stages/prod", "win32", PROGRAM_DATA)).toBeNull();
  });
});

describe("systemd", () => {
  it("enables and restarts the unit, as install always did", () => {
    const { calls, runner } = fakeRunner();
    const manager = createPhiSystemdServiceManager({ runner, hasSystemctl: () => true });
    expect(manager.unavailableReason()).toBeNull();
    manager.enableAndRestart({ stage: "prod", root: "/srv/phis/stages/prod", name: "phis@prod.service" });
    expect(calls).toEqual(["systemctl enable -q phis@prod.service", "systemctl restart phis@prod.service"]);
  });

  it("says when there is no systemctl", () => {
    const manager = createPhiSystemdServiceManager({ runner: fakeRunner().runner, hasSystemctl: () => false });
    expect(manager.unavailableReason()).toBe("no systemctl on this host");
  });

  it("stops and disables only what runs or is enabled", () => {
    const target = { stage: "prod", root: "/srv/phis/stages/prod", name: "phis@prod.service" };
    const running = fakeRunner({ "systemctl --quiet is-enabled phis@prod.service": { status: 1 } });
    expect(createPhiSystemdServiceManager({ runner: running.runner, systemdRunning: () => true }).stopAndDisable(target))
      .toEqual({ active: true, enabled: false });
    expect(running.calls.at(-1)).toBe("systemctl disable --now phis@prod.service");

    const idle = fakeRunner({
      "systemctl --quiet is-active phis@prod.service": { status: 3 },
      "systemctl --quiet is-enabled phis@prod.service": { status: 1 },
    });
    expect(createPhiSystemdServiceManager({ runner: idle.runner, systemdRunning: () => true }).stopAndDisable(target))
      .toEqual({ active: false, enabled: false });
    expect(idle.calls).not.toContain("systemctl disable --now phis@prod.service");

    const none = fakeRunner();
    expect(createPhiSystemdServiceManager({ runner: none.runner, systemdRunning: () => false }).stopAndDisable(target))
      .toEqual({ active: false, enabled: false });
    expect(none.calls).toEqual([]);
  });

  it("reloads a web server, and refuses to on Windows", () => {
    const { calls, runner } = fakeRunner();
    reloadPhiWebServer("nginx", "reload-or-restart", { platform: "linux", runner });
    expect(calls).toEqual(["systemctl reload-or-restart nginx"]);
    expect(() => reloadPhiWebServer("apache2", "reload", { platform: "win32", runner })).toThrow(/Linux-only/u);
  });
});

describe("the programs of the Windows system", () => {
  it("are looked for on the PATH alone, never in the current folder", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    const { calls, runner } = fakeRunner();
    expect(commandExists("caddy", "win32", runner)).toBe(true);
    expect(calls).toEqual(["C:\\Windows\\System32\\where.exe /q $PATH:caddy"]);
    vi.unstubAllEnvs();
  });

  it("are named by their full path in the system directory, and by no bare name without one", () => {
    expect(resolvePhiWindowsSystemCommand("icacls.exe", { SystemRoot: "D:\\Windows" })).toBe("D:\\Windows\\System32\\icacls.exe");
    expect(() => resolvePhiWindowsSystemCommand("sc.exe", {})).toThrow(/SystemRoot is not set/u);
  });
});

describe("WinSW", () => {
  // The system's programs are called by their full path, never by a bare name.
  beforeEach(() => void vi.stubEnv("SystemRoot", "C:\\Windows"));
  afterEach(() => void vi.unstubAllEnvs());
  const system32 = "C:\\Windows\\System32";

  const stageRoot = "C:\\ProgramData\\phis\\stages\\prod";
  const target = { stage: "prod", root: stageRoot, name: "phis-prod" };
  const serviceExe = "C:\\ProgramData\\phis\\stages\\prod\\service\\phis-prod.exe";

  function windowsManager(answers: Record<string, Partial<PhiProcessResult>>, existing: string[] = []) {
    const { calls, runner } = fakeRunner(answers);
    const files = new Map<string, string>(existing.map((file) => [file, ""]));
    const directories: string[] = [];
    const copies: string[] = [];
    const staticConfigs: string[] = [];
    const manager = createPhiWinswServiceManager({
      winswExecutable: "C:\\Program Files\\phis\\winsw.exe",
      appRoot: "C:\\Program Files\\phis\\server",
      nodeExecutable: "C:\\Program Files\\phis\\node\\node.exe",
      logRoot: "C:\\ProgramData\\phis\\logs",
      runner,
      fileSystem: {
        exists: (file) => files.has(file),
        mkdir: (directory) => void directories.push(directory),
        write: (file, content) => void files.set(file, content),
        copy: (from, to) => {
          copies.push(`${from} -> ${to}`);
          files.set(to, "");
        },
        sameFile: () => false,
      },
      ensureEnvFile: (root) => void calls.push(`write ${root}\\.env`),
      ensureStaticConfig: (root) => void staticConfigs.push(root),
      sharedDirectories: () => ({
        media: ["C:\\ProgramData\\phis\\media"],
        shared: ["C:\\ProgramData\\phis\\sites", "C:\\ProgramData\\phis\\npm-cache"],
      }),
    });
    return { manager, calls, files, directories, copies, staticConfigs };
  }

  // What every enable runs before it writes the stage's .env: no service yet, so no account.
  const closing = `${system32}\\icacls.exe ${stageRoot} /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F`;
  const envWrite = `write ${stageRoot}\\.env`;
  // What every enable runs between installing (or re-pointing) the service and starting it.
  const sid = "*S-1-5-80-1716864358-3299740524-1969328918-2459088120-4048888724";
  const icacls = [
    `${system32}\\icacls.exe ${stageRoot} /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F /grant:r ${sid}:(OI)(CI)M`,
    `${system32}\\icacls.exe ${stageRoot}\\config /reset /T /C /L /Q`,
    `${system32}\\icacls.exe ${stageRoot}\\config /grant:r ${sid}:(OI)(CI)M`,
    `${system32}\\icacls.exe ${stageRoot}\\.env /reset`,
    `${system32}\\icacls.exe C:\\ProgramData\\phis\\logs\\prod /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F /grant:r ${sid}:(OI)(CI)M`,
    `${system32}\\icacls.exe C:\\ProgramData\\phis\\media /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F /grant:r ${sid}:(OI)(CI)M`,
    `${system32}\\icacls.exe C:\\ProgramData\\phis\\sites /grant:r ${sid}:(OI)(CI)M`,
    `${system32}\\icacls.exe C:\\ProgramData\\phis\\npm-cache /grant:r ${sid}:(OI)(CI)M`,
  ];

  it("is unavailable until the WinSW executable is there", () => {
    expect(windowsManager({}).manager.unavailableReason()).toMatch(/WinSW is not at .*winsw\.exe; set PHIS_WINSW_EXE/u);
    expect(windowsManager({}, ["C:\\Program Files\\phis\\winsw.exe"]).manager.unavailableReason()).toBeNull();
  });

  it("prepares a stage before its first secret: creates its config directory and closes the root", () => {
    const { manager, calls, directories } = windowsManager({});
    manager.prepareStage!(target);
    expect(directories).toEqual([`${stageRoot}\\config`]);
    expect(calls).toEqual([closing]);
  });

  it("defines, installs, closes the stage to all but its account, and starts a new service", () => {
    const { manager, calls, files, directories, copies, staticConfigs } = windowsManager({});
    manager.enableAndRestart(target);
    expect(copies).toEqual([`C:\\Program Files\\phis\\winsw.exe -> ${serviceExe}`]);
    expect(staticConfigs).toEqual([stageRoot]);
    expect(directories).toEqual([
      "C:\\ProgramData\\phis\\stages\\prod\\config",
      "C:\\ProgramData\\phis\\stages\\prod\\service",
      "C:\\ProgramData\\phis\\logs\\prod",
      "C:\\ProgramData\\phis\\media",
      "C:\\ProgramData\\phis\\sites",
      "C:\\ProgramData\\phis\\npm-cache",
    ]);
    expect(calls).toEqual([closing, envWrite, `${serviceExe} install`, ...icacls, `${serviceExe} start`]);
    expect(files.get("C:\\ProgramData\\phis\\stages\\prod\\service\\phis-prod.xml")).toContain("<id>phis-prod</id>");
  });

  it("points an installed, running service at its account again and restarts it, leaving its executable alone", () => {
    // WinSW 2 has no `refresh`; the service reads its XML at the restart.
    const { manager, calls, copies } = windowsManager({ [`${serviceExe} status`]: { stdout: "Started\n" } }, [serviceExe]);
    manager.enableAndRestart(target);
    expect(copies).toEqual([]);
    expect(calls).toEqual([
      closing,
      envWrite,
      `${serviceExe} status`,
      `${system32}\\sc.exe config phis-prod obj= NT SERVICE\\phis-prod start= auto`,
      ...icacls,
      `${serviceExe} restart`,
    ]);
  });

  it("starts an installed service that is stopped", () => {
    const { manager, calls } = windowsManager({ [`${serviceExe} status`]: { stdout: "Stopped\n" } }, [serviceExe]);
    manager.enableAndRestart(target);
    expect(calls.at(-1)).toBe(`${serviceExe} start`);
  });

  it("starts nothing when the access rules cannot be set", () => {
    const { manager, calls } = windowsManager({ [icacls[0]!]: { status: 1332, stderr: "No mapping between account names and security IDs was done." } });
    expect(() => manager.enableAndRestart(target)).toThrow(/No mapping between account names/u);
    expect(calls.at(-1)).toBe(icacls[0]);
  });

  it("writes no .env when the stage root cannot be closed first", () => {
    const { manager, calls } = windowsManager({ [closing]: { status: 5, stderr: "Access is denied." } });
    expect(() => manager.enableAndRestart(target)).toThrow(/Access is denied/u);
    expect(calls).toEqual([closing]);
  });

  it("passes WinSW's refusal on, which names the missing elevation", () => {
    const { manager } = windowsManager({ [`${serviceExe} install`]: { status: 1, stderr: "Access is denied." } });
    expect(() => manager.enableAndRestart(target)).toThrow(/phis-prod\.exe install` failed:\nAccess is denied\./u);
  });

  it("stops and uninstalls what is there", () => {
    const running = windowsManager({ [`${serviceExe} status`]: { stdout: "Active (running)" } }, [serviceExe]);
    expect(running.manager.stopAndDisable(target)).toEqual({ active: true, enabled: true });
    expect(running.calls).toEqual([`${serviceExe} status`, `${serviceExe} stop`, `${serviceExe} uninstall`]);

    const never = windowsManager({});
    expect(never.manager.stopAndDisable(target)).toEqual({ active: false, enabled: false });
    expect(never.calls).toEqual([]);
  });

  it("reads both WinSW generations' status", () => {
    expect(readPhiWinswStatus("NonExistent")).toEqual({ installed: false, active: false });
    expect(readPhiWinswStatus("Started")).toEqual({ installed: true, active: true });
    expect(readPhiWinswStatus("Stopped")).toEqual({ installed: true, active: false });
    expect(readPhiWinswStatus("Active (running)")).toEqual({ installed: true, active: true });
    expect(readPhiWinswStatus("Inactive (stopped)")).toEqual({ installed: true, active: false });
  });

  it("finds WinSW beside the server directory unless it is named", () => {
    expect(resolvePhiWinswExecutable({}, "C:\\Program Files\\phis\\server")).toBe("C:\\Program Files\\phis\\winsw.exe");
    expect(resolvePhiWinswExecutable({ PHIS_WINSW_EXE: "D:\\tools\\WinSW-x64.exe" }, "C:\\x"))
      .toBe("D:\\tools\\WinSW-x64.exe");
  });

  it("writes a definition that keeps the stage's secrets in its .env", () => {
    const xml = renderPhiWinswServiceXml({
      id: "phis-prod",
      stage: "prod",
      stageRoot,
      appRoot: "C:\\Program Files\\phis\\server",
      nodeExecutable: "C:\\Program Files\\phis\\node\\node.exe",
      logDirectory: "C:\\ProgramData\\phis\\logs\\prod",
    });
    expect(xml).toContain("<executable>C:\\Program Files\\phis\\node\\node.exe</executable>");
    expect(xml).toContain(
      "<arguments>--env-file-if-exists=\"C:\\ProgramData\\phis\\stages\\prod\\.env\" "
        + "\"C:\\Program Files\\phis\\server\\server.js\"</arguments>",
    );
    expect(xml).toContain('<env name="PHIS_ROOT" value="C:\\ProgramData\\phis\\stages\\prod" />');
    expect(xml).toContain('<env name="PHIS_ADMIN_LOG_FILES" value="C:\\ProgramData\\phis\\logs\\prod" />');
    expect(xml).toContain('<log mode="roll-by-size">');
    expect(xml).not.toContain("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY");
  });

  it("runs the service as the stage's virtual account, with the shipped node and npm first on the PATH", () => {
    const xml = renderPhiWinswServiceXml({
      id: "phis-prod",
      stage: "prod",
      stageRoot,
      appRoot: "C:\\Program Files\\phis\\server",
      nodeExecutable: "C:\\Program Files\\phis\\node\\node.exe",
      logDirectory: "C:\\ProgramData\\phis\\logs\\prod",
    });
    // WinSW 2.12 reads <domain>, <user>, <password> and <allowservicelogon>; a virtual account has no password.
    expect(xml).toContain("<serviceaccount>\n    <domain>NT SERVICE</domain>\n    <user>phis-prod</user>\n  </serviceaccount>");
    expect(xml).not.toContain("<password>");
    expect(xml).not.toContain("allowservicelogon");
    expect(xml).toContain('<env name="PATH" value="C:\\Program Files\\phis\\node;%PATH%" />');
  });
});

describe("the stage's virtual account", () => {
  it("has the SID Windows derives from the service name, whatever its case", () => {
    // `sc showsid wuauserv` and `sc showsid TrustedInstaller` on Windows 11.
    expect(resolvePhiWindowsServiceSid("wuauserv")).toBe("S-1-5-80-1014140700-3308905587-3330345912-272242898-93311788");
    expect(resolvePhiWindowsServiceSid("TrustedInstaller")).toBe("S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464");
    expect(resolvePhiWindowsServiceSid("PHIS-PROD")).toBe(resolvePhiWindowsServiceSid("phis-prod"));
  });

  it("is granted the stage, its log directory and the shared directories, and nobody else the secrets", () => {
    const plan = planPhiWindowsStageAcls({
      serviceName: "phis-test",
      stageRoot: "D:\\Data\\phis\\stages\\test",
      logDirectory: "D:\\Data\\phis\\logs\\test",
      mediaDirectories: [],
      sharedDirectories: ["D:\\Data\\phis\\sites"],
    });
    const sid = `*${resolvePhiWindowsServiceSid("phis-test")}`;
    expect(plan[0]).toEqual([
      "D:\\Data\\phis\\stages\\test", "/inheritance:r",
      "/grant:r", "*S-1-5-18:(OI)(CI)F", "/grant:r", "*S-1-5-32-544:(OI)(CI)F", "/grant:r", `${sid}:(OI)(CI)M`,
    ]);
    // No grant anywhere names BUILTIN\Users (S-1-5-32-545) or Everyone (S-1-1-0).
    expect(plan.flat().filter((arg) => /S-1-5-32-545|S-1-1-0/u.test(arg))).toEqual([]);
    expect(plan.at(-1)).toEqual(["D:\\Data\\phis\\sites", "/grant:r", `${sid}:(OI)(CI)M`]);
  });

  it("is not named when the stage is closed before its secrets are written, before the service exists", () => {
    expect(planPhiWindowsStageClosing("D:\\Data\\phis\\stages\\test")).toEqual([
      "D:\\Data\\phis\\stages\\test", "/inheritance:r",
      "/grant:r", "*S-1-5-18:(OI)(CI)F", "/grant:r", "*S-1-5-32-544:(OI)(CI)F",
    ]);
  });
});

describe("the stage's static configuration", () => {
  let directory: string;

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("is the package's, linked or copied when the stage has none, and a stage's own stays", () => {
    directory = mkdtempSync(path.join(tmpdir(), "phis-stage-config-"));
    const source = path.join(directory, "share", "phis-config.json");
    mkdirSync(path.dirname(source));
    writeFileSync(source, '{"sites":{}}\n');
    const stage = path.join(directory, "stage");
    const first = ensurePhiStageStaticConfig(stage, source);
    expect(["link", "copy"]).toContain(first.written);
    expect(readFileSync(first.path, "utf8")).toBe('{"sites":{}}\n');
    expect(ensurePhiStageStaticConfig(stage, source).written).toBeNull();

    rmSync(first.path);
    writeFileSync(first.path, "{}\n");
    expect(ensurePhiStageStaticConfig(stage, source).written).toBeNull();
    expect(readFileSync(first.path, "utf8")).toBe("{}\n");
  });

  it("is looked for beside the server directory", () => {
    expect(resolvePhiWindowsStaticConfig("C:\\Program Files\\phis\\server")).toBe("C:\\Program Files\\phis\\share\\phis-config.json");
  });
});

describe("the stage's .env", () => {
  let directory: string;

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("is written as the Debian package leaves it, and keeps what is there", () => {
    directory = mkdtempSync(path.join(tmpdir(), "phis-stage-env-"));
    expect(ensurePhiStageEnvFile(directory).written).toEqual(["PORT", "HOSTNAME", "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY"]);
    const first = readFileSync(path.join(directory, ".env"), "utf8");
    expect(first).toMatch(/^PORT=5301\nHOSTNAME=127\.0\.0\.1\nNEXT_SERVER_ACTIONS_ENCRYPTION_KEY=[A-Za-z0-9+/]{43}=\n$/u);
    expect(ensurePhiStageEnvFile(directory).written).toEqual([]);
    expect(readFileSync(path.join(directory, ".env"), "utf8")).toBe(first);

    writeFileSync(path.join(directory, ".env"), "PORT=5302");
    expect(ensurePhiStageEnvFile(directory).written).toEqual(["NEXT_SERVER_ACTIONS_ENCRYPTION_KEY"]);
    expect(readFileSync(path.join(directory, ".env"), "utf8")).toMatch(/^PORT=5302\nNEXT_SERVER_ACTIONS_ENCRYPTION_KEY=/u);
  });
});
