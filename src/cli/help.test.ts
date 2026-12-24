import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { PHIS_COMMAND_FLAGS } from "./argv.mts";
import { PHIS_COMMAND_HOSTS, renderPhisCommandHelp, renderPhisCommandsByHost } from "./help.mts";

function runPhis(args: string[]) {
  return execFileSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--experimental-strip-types",
      path.join(import.meta.dirname, "phis.mts"),
      ...args,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
}

describe("phis help", () => {
  it("says for every command where it runs and whose it is, and for nothing else", () => {
    expect(Object.keys(PHIS_COMMAND_HOSTS).sort()).toEqual(Object.keys(PHIS_COMMAND_FLAGS).sort());
  });

  it("finds every command's usage in the usage text", () => {
    const usage = runPhis(["--help"]);
    const missing = Object.keys(PHIS_COMMAND_FLAGS).filter((command) =>
      !renderPhisCommandHelp(command, usage).split("\n")[0]!.includes(" ")
      || !new RegExp(`^\\s*phis ${command.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:\\s|$)`, "mu").test(usage));
    expect(missing).toEqual([]);
  });

  it("prints one command's help", () => {
    const help = runPhis(["translations", "import", "--help"]);
    expect(help).toMatch(/^\s*phis translations import --file/u);
    expect(help).toMatch(/Runs on the core host/u);
    expect(help).toMatch(/--replace-source/u);
  });

  it("prints the help of the commands two words begin, and the whole text for words no command begins with", () => {
    const help = runPhis(["auth", "provider", "--help"]);
    expect(help).toMatch(/^\s*phis auth provider add /u);
    expect(help).toMatch(/phis auth provider set /u);
    expect(help).not.toMatch(/phis site add/u);
    expect(runPhis(["nothing", "--help"])).toMatch(/phis site add/u);
  });

  it("is what docs/CLI.md lists under Commands by host", () => {
    const doc = readFileSync(path.join(import.meta.dirname, "..", "..", "docs", "CLI.md"), "utf8");
    const start = doc.indexOf("<!-- commands-by-host:start -->");
    const end = doc.indexOf("<!-- commands-by-host:end -->");
    expect(start).toBeGreaterThan(0);
    expect(doc.slice(start + "<!-- commands-by-host:start -->".length, end).trim()).toBe(renderPhisCommandsByHost());
  });
});
