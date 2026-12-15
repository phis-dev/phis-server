import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const steps = vi.hoisted(() => ({ command: vi.fn(), release: vi.fn(), products: vi.fn() }));
vi.mock("../lib/site-scaffold.mts", () => ({
  runPhiSitePackageCommand: steps.command,
  buildPhiSiteReleaseArtifact: steps.release,
}));
vi.mock("./module-products.mts", () => ({
  syncModuleProducts: steps.products,
  describeModuleProductOutcome: () => "",
}));
import { runSiteUpdateAfterInstall } from "./site-update.mts";

const PKG = "@acme/pictures";
const PNG = Buffer.from("package-picture");
const sha = createHash("sha256").update(PNG).digest("hex");

describe("the update sequence after package installation", () => {
  let root: string;
  let server: Server;
  let seen: string[];
  let refused: boolean;
  let present: boolean;
  let warn: ReturnType<typeof vi.spyOn>;

  function packageMedia(media: unknown) {
    writeFileSync(path.join(root, "node_modules/@acme/pictures/package.json"), JSON.stringify({ name: PKG, phis: { media } }));
  }
  const run = () => runSiteUpdateAfterInstall({ siteKey: "acme", siteRoot: root, packageNames: [PKG], manager: "npm", serverActionsKey: "actions-key", json: true });

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "phis-update-media-"));
    mkdirSync(path.join(root, "node_modules/@acme/pictures"), { recursive: true });
    writeFileSync(path.join(root, "node_modules/@acme/pictures/icon.png"), PNG);
    packageMedia({ files: [{ key: "icon", file: "icon.png", alt: "Icon" }] });
    seen = [];
    refused = false;
    present = false;
    for (const mock of Object.values(steps)) mock.mockReset();
    steps.products.mockResolvedValue({ site: "acme", proposed: 0, items: [], refused: [] });
    steps.release.mockResolvedValue({ releaseId: "test-release" });
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    server = createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      request.resume();
      request.on("end", () => {
        response.setHeader("content-type", "application/json");
        if (request.method === "GET") {
          response.end(JSON.stringify({ folders: [], files: present ? [{ packageName: PKG, key: "icon", assetId: 7, sourceChecksum: sha, bound: false }] : [] }));
        } else {
          if (!refused) present = true;
          response.end(JSON.stringify({ result: { kind: "file", packageName: PKG, key: "icon", status: refused ? "refused" : "created", ...(refused ? { reason: "media_quota_exceeded", detail: "The Site Space quota is used up." } : { assetId: 7 }) } }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    mkdirSync(path.join(root, "config"));
    writeFileSync(path.join(root, "config/site-runtime.json"), JSON.stringify({ phis: { apiBaseUrl: `http://127.0.0.1:${port}` } }));
    writeFileSync(path.join(root, "config", "phis-site-credential"), "test-token");
  });
  afterEach(async () => {
    warn.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });

  function expectBuilt() {
    // The build, and only the build, gets the Site's Server Actions key.
    expect(steps.command.mock.calls).toEqual([
      [root, "npm", ["run", "typecheck"]],
      [root, "npm", ["run", "build"], { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: "actions-key" }],
    ]);
    expect(steps.release).toHaveBeenCalledWith(root);
  }

  it("warns on unreachable Core, defers products and completes the build even with JSON output", async () => {
    writeFileSync(path.join(root, "config/site-runtime.json"), JSON.stringify({ phis: { apiBaseUrl: "http://127.0.0.1:1" } }));
    writeFileSync(path.join(root, "config", "phis-site-credential"), "test-token");
    expect(await run()).toMatchObject({ moduleMedia: null, moduleProducts: null, release: { releaseId: "test-release" } });
    expect(warn.mock.calls[0]![0]).toMatch(/@acme\/pictures.*not reachable.*Continuing.*phis module media sync --site acme/);
    expect(warn.mock.calls[1]![0]).toMatch(/proposals deferred.*phis module products sync --site acme/);
    expect(steps.products).not.toHaveBeenCalled();
    expectBuilt();
  });

  it("warns with package/key/reason for refused media, defers products and completes the build", async () => {
    refused = true;
    expect(await run()).toMatchObject({ moduleMedia: { refused: [{ key: "icon" }] }, moduleProducts: null });
    expect(warn.mock.calls[0]![0]).toMatch(/@acme\/pictures.*icon.*media_quota_exceeded.*phis module media sync --site acme/);
    expect(steps.products).not.toHaveBeenCalled();
    expectBuilt();
  });

  it("warns for invalid declarations and builds without contacting Core or changing proposals", async () => {
    packageMedia({ files: [{ key: "BAD", file: "icon.png", alt: "Icon" }] });
    await run();
    expect(warn.mock.calls[0]![0]).toMatch(/invalid.*|invalid[\s\S]*BAD/);
    expect(warn.mock.calls[0]![0]).toContain(PKG);
    expect(seen).toEqual([]);
    expect(steps.products).not.toHaveBeenCalled();
    expectBuilt();
  });

  it("uses the shared idempotent sync and does not upload an already-present picture", async () => {
    await run();
    await run();
    expect(seen).toEqual(["GET /api/v1/module-media", "POST /api/v1/module-media/file", "GET /api/v1/module-media"]);
    expect(steps.products).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips media Core requests when no media are declared, then builds", async () => {
    packageMedia(undefined);
    expect(await run()).toMatchObject({ moduleMedia: { declared: 0 } });
    expect(seen).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(steps.products).toHaveBeenCalledTimes(1);
    expectBuilt();
  });

  it("retains product failures after successful media and stops before the build", async () => {
    steps.products.mockRejectedValue(new Error("product failure"));
    await expect(run()).rejects.toThrow("product failure");
    expect(steps.command).not.toHaveBeenCalled();
    expect(steps.release).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

// The entry point cannot be imported without running a command; pin its hooks without live installs/builds.
describe("the CLI media hooks", () => {
  const source = readFileSync(path.join(import.meta.dirname, "phis.mts"), "utf8");
  it("calls the tested update sequence after package installation and only in update mode", () => {
    const command = source.slice(source.indexOf("async function runSiteScaffoldCommand("), source.indexOf("async function updateSiteFields("));
    expect(command.indexOf("await runPhiSitePackageCommand(result.root, manager, resolvePhiSiteInstallArgs"))
      .toBeLessThan(command.indexOf('mode === "update" ? await runSiteUpdateAfterInstall('));
    expect(command).not.toContain("await syncModuleMedia(");
  });
  it("syncs installed additions only and keeps the not-installed hint", () => {
    const command = source.slice(source.indexOf('  if (command === "add") {'), source.indexOf('  if (command === "del") {'));
    expect(command).toMatch(/if \(report.root !== null\) \{\s+await syncModuleMediaWithWarnings\(\{ siteKey: site.key, siteRoot, packageNames: \[packageName\] \}\)/);
    expect(command).toContain("Then run phis module sync --site");
  });
  it("adds the read-only media check to site diagnostics with source failures caught as warnings", () => {
    const command = source.slice(source.indexOf("async function runSiteCheckCommand("), source.indexOf("function reportUnplacedSiteModulePackages("));
    expect(command).toMatch(/try \{\s+await checkModuleMedia\(/);
    expect(command).toContain("Could not locate Module media declarations");
    expect(command).not.toMatch(/await syncModuleMedia/);
  });
});
