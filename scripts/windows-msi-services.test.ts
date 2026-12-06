import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PHIS_SERVICES_MODES,
  encodePowerShellCommand,
  renderPhisServicesFragment,
  stripPowerShellComments,
} from "./windows-msi-services.mjs";

const scriptFile = fileURLToPath(new URL("../windows/phis-services.ps1", import.meta.url));
const script = readFileSync(scriptFile, "utf8");

function decode(encoded: string) {
  return Buffer.from(encoded, "base64").toString("utf16le");
}

describe("the MSI fragment that carries phis-services.ps1", () => {
  const fragment = renderPhisServicesFragment(script);
  const properties = new Map([...fragment.matchAll(/<Property Id="([^"]+)" Value="([^"]+)" \/>/gu)].map((match) => [match[1]!, match[2]!]));

  it("holds one -EncodedCommand per mode, with the mode set in front of the script", () => {
    expect([...properties.keys()]).toEqual(Object.values(PHIS_SERVICES_MODES));
    for (const [mode, id] of Object.entries(PHIS_SERVICES_MODES)) {
      const command = decode(properties.get(id)!);
      expect(command.startsWith(`$Mode = '${mode}'\n`)).toBe(true);
      expect(command).toContain("function Invoke-PhisServices");
      expect(properties.get(id)!.length).toBeLessThan(30_000);
    }
  });

  it("leaves the comments out of the command", () => {
    const stripped: string = stripPowerShellComments(script);
    expect(stripped).not.toMatch(/<#|#>/u);
    expect(stripped.split("\n").some((line) => line.startsWith("#"))).toBe(false);
    // A `#` inside a line is code, not a comment.
    expect(stripPowerShellComments("$a = 'x#y'\n  # gone\n<#\nblock\n#>\n$b = 1")).toBe("$a = 'x#y'\n$b = 1");
  });
});

const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** phis-services.ps1 dot-sourced, its service and registry functions replaced by ones that record the calls. */
const HARNESS = String.raw`
param([string]$Script)
. $Script
$state = $env:PHIS_TEST_STATE | ConvertFrom-Json
$script:services = @($state.services)
$script:record = @($state.record | Where-Object { $_ })
$script:calls = New-Object System.Collections.ArrayList
function Get-PhisStageServices { @($script:services) }
function Read-PhisRecord { @($script:record) }
function Write-PhisRecord([string[]]$Names) { $script:record = $Names; [void]$script:calls.Add("record " + ($Names -join ',')) }
function Clear-PhisRecord { $script:record = @(); [void]$script:calls.Add('clear') }
function Stop-PhisService([string]$Name) { [void]$script:calls.Add("stop $Name"); if (@($state.hang) -contains $Name) { throw 'Time out has expired' } }
function Start-PhisService([string]$Name) { [void]$script:calls.Add("start $Name"); if (@($state.fail) -contains $Name) { throw 'Cannot start' } }
function Set-PhisStartMode([string]$Name, [string]$Mode) { [void]$script:calls.Add("mode $Name $Mode") }
$code = Invoke-PhisServices $state.mode
[Console]::Out.WriteLine('RESULT ' + (ConvertTo-Json -Compress -InputObject @{ code = $code; calls = @($script:calls); record = @($script:record) }))
`;

// Each case starts Windows PowerShell, which takes seconds when the whole suite runs beside it.
describe.runIf(process.platform === "win32")("phis-services.ps1 in Windows PowerShell", { timeout: 30_000 }, () => {
  let directory: string;
  let harness: string;

  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), "phis-services-"));
    harness = path.join(directory, "harness.ps1");
    writeFileSync(harness, HARNESS);
  });

  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  function powershellRun(args: string[], env: Record<string, string> = {}) {
    const result = spawnSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  type Service = { Name: string; State: string; StartMode: string };
  function scenario(state: { mode: string; services: Service[]; record?: string[]; hang?: string[]; fail?: string[] }) {
    const { status, output } = powershellRun(["-File", harness, scriptFile], { PHIS_TEST_STATE: JSON.stringify(state) });
    const line = output.split(/\r?\n/u).find((entry) => entry.startsWith("RESULT "));
    if (status !== 0 || !line) throw new Error(`the harness failed (${status}):\n${output}`);
    const result = JSON.parse(line.slice("RESULT ".length)) as { code: number; calls: string[] | string | null; record: string[] | string | null };
    const list = (value: string[] | string | null) => (value === null ? [] : Array.isArray(value) ? value : [value]);
    return { code: result.code, calls: list(result.calls), record: list(result.record), output };
  }

  const prod = { Name: "phis-prod", State: "Running", StartMode: "Auto" };
  const test = { Name: "phis-test", State: "Stopped", StartMode: "Auto" };
  const staging = { Name: "phis-staging", State: "Running", StartMode: "Auto" };

  it("runs as an encoded command, as the MSI starts it", () => {
    const encoded = encodePowerShellCommand(`$Mode = 'none'\n${stripPowerShellComments(script)}\n`);
    const { status, output } = powershellRun(["-EncodedCommand", encoded]);
    expect(output).toContain("phis services: ERROR: unknown mode 'none'");
    expect(status).toBe(2);
  });

  it("takes only the WinSW copy in a stage's service directory, with its XML, for a stage service", () => {
    const stages = path.join(directory, "stages");
    mkdirSync(path.join(stages, "prod", "service"), { recursive: true });
    writeFileSync(path.join(stages, "prod", "service", "phis-prod.xml"), "<service />");
    mkdirSync(path.join(stages, "nox", "service"), { recursive: true });
    const exe = (stage: string) => path.join(stages, stage, "service", `phis-${stage}.exe`);
    const cases: [string, string, boolean][] = [
      ["phis-prod", `"${exe("prod")}"`, true],
      ["phis-prod", exe("prod"), true],
      ["phis-prod", `${exe("prod").toUpperCase()} --flag`, true],
      ["phis-test", `"${exe("prod")}"`, false],
      ["phis-nox", `"${exe("nox")}"`, false],
      ["phis-prod", `"C:\\Program Files\\phis\\winsw.exe"`, false],
      ["phisprod", `"${exe("prod")}"`, false],
      ["phis-Prod Ext", `"${exe("prod")}"`, false],
    ];
    const lines = cases.map(([name, image]) => `Test-PhisStageService '${name}' '${image.replace(/'/gu, "''")}' '${stages}'`);
    const { status, output } = powershellRun(["-Command", `. '${scriptFile}'; ${lines.join("; ")}`]);
    expect(status).toBe(0);
    expect(output.trim().split(/\r?\n/u)).toEqual(cases.map(([, , expected]) => (expected ? "True" : "False")));
  });

  it("stops the running stage services, recording them first, together with an earlier record", () => {
    const result = scenario({ mode: "stop", services: [prod, test, staging], record: ["phis-old"] });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual(["record phis-old,phis-prod,phis-staging", "stop phis-prod", "stop phis-staging"]);
  });

  it("records nothing when no stage service runs", () => {
    const result = scenario({ mode: "stop", services: [test] });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([]);
  });

  it("fails, naming the service, when one does not stop, and keeps the record for the rollback", () => {
    const result = scenario({ mode: "stop", services: [prod, staging], hang: ["phis-prod"] });
    expect(result.code).toBe(1);
    expect(result.calls).toEqual(["record phis-prod,phis-staging", "stop phis-prod"]);
    expect(result.record).toEqual(["phis-prod", "phis-staging"]);
    expect(result.output).toContain("ERROR: phis-prod did not stop within 60 s");
  });

  it("starts exactly the recorded services again, enabling one an uninstall disabled, and clears the record", () => {
    const result = scenario({
      mode: "start",
      services: [{ ...prod, State: "Stopped" }, { ...staging, State: "Stopped", StartMode: "Disabled" }, test],
      record: ["phis-prod", "phis-staging", "phis-gone"],
    });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual(["start phis-prod", "mode phis-staging Automatic", "start phis-staging", "clear"]);
    expect(result.output).toContain("phis-gone is no stage service any more");
  });

  it("warns about a service that does not start and goes on", () => {
    const result = scenario({ mode: "start", services: [prod, staging], record: ["phis-prod", "phis-staging"], fail: ["phis-prod"] });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual(["start phis-prod", "start phis-staging", "clear"]);
    expect(result.output).toContain("WARNING: phis-prod did not start");
  });

  it("starts nothing without a record", () => {
    const result = scenario({ mode: "start", services: [prod] });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([]);
  });

  it("disables every stage service at an uninstall, leaves them registered, and clears the record", () => {
    const result = scenario({
      mode: "uninstall",
      services: [{ ...prod, State: "Stopped" }, staging, { ...test, StartMode: "Disabled" }],
      record: ["phis-prod"],
    });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual(["mode phis-prod Disabled", "stop phis-staging", "mode phis-staging Disabled", "clear"]);
  });
});
