import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The commands on a Site's host need no database (0.15, H2): `phis update` takes the Site from its key and
 * the configuration, as `phis site static` does, so the Site's own account runs it. Proven against a stage
 * with no database at all: the update goes past the Site and stops at the first thing of the Site's host
 * it checks -- a broken instance link -- not at the missing `database.uri`.
 */
function runPhis(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--experimental-strip-types",
      path.join(import.meta.dirname, "phis.mts"),
      ...args,
    ],
    { encoding: "utf8", timeout: 60_000, env: { ...process.env, PHIS_SKIP_VERSION_CHECK: "1", ...env } },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("phis update without a database", () => {
  let root: string;
  let stage: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "phis-site-host-"));
    stage = path.join(root, "stage");
    mkdirSync(path.join(stage, "config"), { recursive: true });
    mkdirSync(path.join(root, "sites/acme"), { recursive: true });
    mkdirSync(path.join(root, "instances"), { recursive: true });
    writeFileSync(path.join(stage, "config/phis-config.json"), JSON.stringify({
      sites: { sourcePathRoot: path.join(root, "sites"), instancePathRoot: path.join(root, "instances") },
    }));
    // The instance link leads nowhere: what `phis update` checks first on the Site's host, before it builds.
    symlinkSync(path.join(root, "sites/acme/.phis/releases/gone"), path.join(root, "instances/acme"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("takes the Site from its key and the configuration, never from the database", () => {
    const { status, output } = runPhis(["update", "acme", "--root", stage]);
    expect(status).not.toBe(0);
    expect(output).toMatch(/The instance path .*instances\/acme .*leads nowhere/u);
    expect(output).not.toMatch(/database/iu);
  });

  it("refuses a key that is none, without a database to ask", () => {
    const { status, output } = runPhis(["update", "../acme", "--root", stage]);
    expect(status).not.toBe(0);
    expect(output).toMatch(/Not a site key: \.\.\/acme/u);
  });

  // Root reads every file: an account that may not read the runtime file cannot be stood in for there.
  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "goes on without a runtime file this account may not read, and refuses --as there, naming why",
    () => {
      const runtime = path.join(stage, "config/phis-runtime.json");
      writeFileSync(runtime, JSON.stringify({ api: { internalToken: "operator-token" } }));
      chmodSync(runtime, 0o000);

      const plain = runPhis(["update", "acme", "--root", stage]);
      expect(plain.output).toMatch(/phis-runtime\.json is not this account's to read/u);
      expect(plain.output).toMatch(/leads nowhere/u);

      const as = runPhis(["update", "acme", "--root", stage, "--as", "editor@acme.test"]);
      expect(as.status).not.toBe(0);
      expect(as.output).toMatch(/phis update --as acts as a member, which is the operator's: it reads api\.internalToken/u);
      expect(as.output).toMatch(/EACCES/u);
      expect(as.output).not.toMatch(/leads nowhere/u);
    },
  );
});
