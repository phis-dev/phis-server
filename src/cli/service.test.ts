import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolvePhisHostLayout } from "../lib/host-layout.ts";
import { resolvePhiStageUnit } from "./proxy.mts";
import {
  createPhiSystemdServiceManager,
  createPhiWinswServiceManager,
  ensurePhiStageEnvFile,
  readPhiWinswStatus,
  reloadPhiWebServer,
  renderPhiWinswServiceXml,
  resolvePhiStageNameFor,
  resolvePhiWinswExecutable,
  type PhiProcessResult,
  type PhiProcessRunner,
} from "./service.mts";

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
      siteInstanceRoot: "/srv/phis/instances",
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
      siteInstanceRoot: "D:\\Data\\phis\\instances",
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

describe("WinSW", () => {
  const stageRoot = "C:\\ProgramData\\phis\\stages\\prod";
  const target = { stage: "prod", root: stageRoot, name: "phis-prod" };
  const serviceExe = "C:\\ProgramData\\phis\\stages\\prod\\service\\phis-prod.exe";

  function windowsManager(answers: Record<string, Partial<PhiProcessResult>>, existing: string[] = []) {
    const { calls, runner } = fakeRunner(answers);
    const files = new Map<string, string>(existing.map((file) => [file, ""]));
    const directories: string[] = [];
    const copies: string[] = [];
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
      ensureEnvFile: () => undefined,
    });
    return { manager, calls, files, directories, copies };
  }

  it("is unavailable until the WinSW executable is there", () => {
    expect(windowsManager({}).manager.unavailableReason()).toMatch(/WinSW is not at .*winsw\.exe; set PHIS_WINSW_EXE/u);
    expect(windowsManager({}, ["C:\\Program Files\\phis\\winsw.exe"]).manager.unavailableReason()).toBeNull();
  });

  it("defines, installs and starts a new service", () => {
    const { manager, calls, files, directories, copies } = windowsManager({});
    manager.enableAndRestart(target);
    expect(copies).toEqual([`C:\\Program Files\\phis\\winsw.exe -> ${serviceExe}`]);
    expect(directories).toEqual(["C:\\ProgramData\\phis\\stages\\prod\\service", "C:\\ProgramData\\phis\\logs\\prod"]);
    expect(calls).toEqual([`${serviceExe} install`, `${serviceExe} start`]);
    expect(files.get("C:\\ProgramData\\phis\\stages\\prod\\service\\phis-prod.xml")).toContain("<id>phis-prod</id>");
  });

  it("takes the definition again and restarts a running service, leaving its executable alone", () => {
    const { manager, calls, copies } = windowsManager({ [`${serviceExe} status`]: { stdout: "Started\n" } }, [serviceExe]);
    manager.enableAndRestart(target);
    expect(copies).toEqual([]);
    expect(calls).toEqual([`${serviceExe} status`, `${serviceExe} refresh`, `${serviceExe} restart`]);
  });

  it("starts an installed service that is stopped", () => {
    const { manager, calls } = windowsManager({ [`${serviceExe} status`]: { stdout: "Inactive (stopped)\n" } }, [serviceExe]);
    manager.enableAndRestart(target);
    expect(calls).toEqual([`${serviceExe} status`, `${serviceExe} refresh`, `${serviceExe} start`]);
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
