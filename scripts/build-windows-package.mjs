#!/usr/bin/env node
/**
 * The Windows package, the counterpart of `debian/rules`: one call builds the server and lays out what the
 * MSI installs into `%ProgramFiles%\phis`.
 *
 *   node scripts/build-windows-package.mjs [--out <dir>] [--skip-build] [--no-verify] [--msi | --no-msi]
 *   node scripts/build-windows-package.mjs --out <dir> --msi-only
 *
 * The layout (`<out>\layout`):
 *
 *   phis.cmd             windows\phis-cli.cmd, the command on the PATH
 *   winsw.exe            WinSW 2.12, which `phis install` copies into each stage (service.mts)
 *   node\                Node.js with npm -- `phis init` and the Site version lookup run npm
 *   server\              server.js, .next, public, node_modules, dist\phis.mjs, phis.cmd, the schema
 *   share\phis-config.json   the static configuration without the Linux paths (`phis install` links it)
 *   LICENSE, NOTICE, THIRD-PARTY-NOTICES.md
 *
 * Windows Installer cannot create junctions, and the links pnpm and the Next tracer leave name absolute
 * targets, so a copied tree breaks. The server is therefore built from a copy of this checkout installed
 * with `nodeLinker: hoisted`, where `node_modules` holds real directories, and whatever link the build still
 * writes (Turbopack's `.next\node_modules\<package>-<hash>`) is copied as what it leads to. The layout is
 * refused if a link is left in it, or if a path would pass Windows' 260 characters under
 * `C:\Program Files\phis`.
 *
 * Node.js and WinSW are downloaded at a pinned version and checked against a pinned SHA-256, into a
 * directory of their own. Then the layout is started once: the CLI's `--version`, and the server on a free
 * port with a scratch stage, until it answers HTTP.
 *
 * Last, the MSI: `windows\phis.wxs` built with WiX v5 into `<out>\phis-<version>-x64.msi`, the version
 * from package.json, together with the fragment that carries `windows\phis-services.ps1` into it
 * (`scripts/windows-msi-services.mjs`) and the WiX Util extension, which `wix extension add` fetches into
 * `<out>\.wix\extensions` once. `--msi-only` builds just the MSI again from `<out>\layout`; each build has a
 * product code of its own, so a second one installs over the first as an upgrade. The MSI is built when `wix` is found (`PHIS_WIX`, the PATH, or `%USERPROFILE%\.dotnet\tools`,
 * where `dotnet tool install --global wix --version 5.0.2` puts it); `--msi` requires it and fails naming
 * what is missing, `--no-msi` leaves it out. WiX runs on .NET: a user-local SDK in `%LOCALAPPDATA%\dotnet`
 * (dotnet-install.ps1) is passed to it as `DOTNET_ROOT` when no `dotnet` is on the PATH.
 *
 * Runs on Windows only (the native modules installed are Windows ones). `--out` defaults to
 * `%TEMP%\phis-windows`; outside the checkout, because a build inside it would be linted, type-checked and
 * watched by a running `next dev`.
 */
import { execFileSync, execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { renderPhisServicesFragment } from "./windows-msi-services.mjs";

const NODE = {
  version: "24.23.0",
  sha256: "7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772",
};
const WINSW = {
  version: "2.12.0",
  // GitHub publishes no checksum for this release; recorded from the release asset on 2026-12-06.
  sha256: "05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da",
};
const NODE_ZIP = `node-v${NODE.version}-win-x64`;
const NODE_URL = `https://nodejs.org/dist/v${NODE.version}/${NODE_ZIP}.zip`;
/** The WiX extension the MSI's custom actions come from (`WixQuietExec`), at the version of WiX itself. */
const WIX_UTIL_EXTENSION = { id: "WixToolset.Util.wixext", version: "5.0.2" };
const WINSW_URL = `https://github.com/winsw/winsw/releases/download/v${WINSW.version}/WinSW-x64.exe`;
/** Where the MSI puts the layout, for the path length check. */
const INSTALL_PREFIX = "C:\\Program Files\\phis\\";
/** The owner's development servers on this kind of host; never chosen for the check. */
const RESERVED_PORTS = new Set([3101, 5301, 52031]);

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  // msi: "auto" builds it when WiX is found, "require" fails without it, "skip" leaves it out.
  const options = { out: path.join(tmpdir(), "phis-windows"), build: true, verify: true, msi: "auto", msiOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out") options.out = path.resolve(argv[++index] ?? "");
    else if (arg === "--skip-build") options.build = false;
    else if (arg === "--no-verify") options.verify = false;
    else if (arg === "--msi") options.msi = "require";
    else if (arg === "--no-msi") options.msi = "skip";
    else if (arg === "--msi-only") options.msiOnly = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (options.msiOnly) {
    if (options.msi === "skip") throw new Error("--msi-only and --no-msi contradict each other");
    options.msi = "require";
  }
  return options;
}

function log(message) {
  console.log(`build-windows-package: ${message}`);
}

/** A command, its output shown. */
function run(command, args, options = {}) {
  log(`${command} ${args.join(" ")}`);
  execFileSync(command, args, { stdio: "inherit", ...options });
}

/** pnpm is pnpm.cmd on Windows, which only a shell starts; the arguments here are fixed words. */
function pnpm(args, cwd) {
  log(`pnpm ${args.join(" ")}`);
  execSync(`pnpm ${args.join(" ")}`, { stdio: "inherit", cwd });
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** A download checked against its pinned hash; one already there with the right hash is kept. */
async function download(url, file, expected) {
  if (existsSync(file) && await sha256(file) === expected) return file;
  log(`download ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  const actual = await sha256(file);
  if (actual !== expected) {
    rmSync(file, { force: true });
    throw new Error(`${url}: SHA-256 ${actual}, expected ${expected}`);
  }
  return file;
}

/**
 * The checkout as Git sees it -- tracked files and new ones not ignored, as they are in the working tree --
 * copied into `<work>\src`. Nothing ignored travels: no runtime config, no `.env`, no `node_modules`.
 */
function copyCheckout(source) {
  rmSync(source, { recursive: true, force: true });
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  let copied = 0;
  for (const file of new Set(listed.split("\0").filter(Boolean))) {
    const from = path.join(repoRoot, file);
    if (!existsSync(from)) continue; // deleted in the working tree
    mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    cpSync(from, path.join(source, file));
    copied += 1;
  }
  log(`copied ${copied} files of the checkout to ${source}`);
}

/**
 * The workspace settings a checkout built alone needs (as `.github/workflows/release.yml` writes them), and
 * the hoisted linker, so that `node_modules` holds directories and not links.
 */
function writeWorkspaceSettings(source) {
  writeFileSync(path.join(source, "pnpm-workspace.yaml"), [
    "nodeLinker: hoisted",
    "allowBuilds:",
    "  argon2: true",
    "  esbuild: true",
    "  sharp: true",
    "  unrs-resolver: true",
    "minimumReleaseAgeExclude:",
    '  - "@phis/*"',
    "",
  ].join("\n"));
}

function build(source) {
  copyCheckout(source);
  writeWorkspaceSettings(source);
  pnpm(["install", "--no-frozen-lockfile"], source);
  pnpm(["build"], source);
  pnpm(["build:cli"], source);
}

/** The app directory in the standalone output: the one with `server.js`, at most one level down. */
function findAppDirectory(standalone) {
  if (existsSync(path.join(standalone, "server.js"))) return standalone;
  for (const entry of readdirSync(standalone, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(path.join(standalone, entry.name, "server.js"))) {
      return path.join(standalone, entry.name);
    }
  }
  throw new Error(`no server.js in ${standalone} -- did the build run?`);
}

/**
 * A copy that follows every link: what lands in the layout is files and directories only. Not `cpSync`
 * with `dereference`: Next links its hashed externals (`.next/node_modules/<name>-<hash>`) to the
 * packages, as junctions where it lacks the right to create symbolic links and as symbolic links where it
 * has it -- an elevated CI runner -- and `cpSync` copied the second kind as links. Each link is resolved
 * here to the directory or file it leads to, whatever its kind.
 */
function copyResolved(from, to) {
  const info = lstatSync(from);
  if (info.isSymbolicLink()) {
    copyResolved(realpathSync(from), to);
  } else if (info.isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) copyResolved(path.join(from, name), path.join(to, name));
  } else {
    copyFileSync(from, to);
  }
}

/**
 * The static configuration the Windows package ships (owner's decision): the checked-in one without the
 * three paths under /srv, which then fall back to %ProgramData%\phis (src/lib/host-layout.ts).
 */
function writeWindowsStaticConfig(source, file) {
  const config = JSON.parse(readFileSync(path.join(source, "config", "phis-config.json"), "utf8"));
  delete config.sites?.sourcePathRoot;
  delete config.sites?.instancePathRoot;
  delete config.media?.local?.rootDir;
  if (config.media?.local && Object.keys(config.media.local).length === 0) delete config.media.local;
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if (text.includes("/srv/")) throw new Error("the Windows phis-config.json still names a path under /srv");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Prebuilt binaries for other systems, which a Windows install never loads. */
function dropForeignBinaries(nodeModules) {
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(directory, entry.name);
      if (entry.name === "prebuilds") {
        for (const platform of readdirSync(child)) {
          if (!platform.startsWith("win32-x64")) rmSync(path.join(child, platform), { recursive: true, force: true });
        }
      } else {
        walk(child);
      }
    }
  };
  if (existsSync(nodeModules)) walk(nodeModules);
}

/** Every path in the layout: refused on a link, and measured against MAX_PATH under the install prefix. */
function checkLayout(layout) {
  const links = [];
  let longest = "";
  let files = 0;
  let bytes = 0;
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      const relative = path.relative(layout, file);
      if (relative.length > longest.length) longest = relative;
      const info = lstatSync(file);
      if (info.isSymbolicLink()) links.push(relative);
      else if (info.isDirectory()) walk(file);
      else {
        files += 1;
        bytes += info.size;
      }
    }
  };
  walk(layout);
  if (links.length > 0) throw new Error(`links left in the layout:\n  ${links.slice(0, 20).join("\n  ")}`);
  const length = INSTALL_PREFIX.length + longest.length;
  if (length >= 260) throw new Error(`${INSTALL_PREFIX}${longest} is ${length} characters, past MAX_PATH`);
  return { files, bytes, longest: `${INSTALL_PREFIX}${longest}`, length };
}

/** What the Debian package refuses to ship from the server directory, refused here too. */
function checkForbidden(server) {
  const forbidden = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = path.relative(server, file).split(path.sep).join("/");
      if (relative === "node_modules" || relative === ".next/static" || relative === ".next/node_modules") continue;
      if (entry.isDirectory()) {
        if (["config", "src", "test", "addons", "debian", "docs"].includes(relative)) forbidden.push(relative);
        else walk(file);
      } else if (/\.md$|\.test\.|^vitest.*\.config\.|^phis-runtime\.json$/u.test(entry.name)) {
        forbidden.push(relative);
      }
    }
  };
  walk(server);
  if (forbidden.length > 0) throw new Error(`must not ship:\n  ${forbidden.join("\n  ")}`);
}

function assemble(source, layout) {
  rmSync(layout, { recursive: true, force: true });
  const server = path.join(layout, "server");
  mkdirSync(server, { recursive: true });
  const standalone = path.join(source, ".next", "standalone");
  const app = findAppDirectory(standalone);
  // Only what runs, by name, as debian/rules takes it: the tracer copies the whole checkout beside it.
  for (const name of ["server.js", "package.json", ".next", "public", "node_modules"]) {
    if (existsSync(path.join(app, name))) copyResolved(path.join(app, name), path.join(server, name));
  }
  // A build whose tracing root is above the app keeps the hoisted packages at the top of the output.
  if (app !== standalone && existsSync(path.join(standalone, "node_modules"))) {
    copyResolved(path.join(standalone, "node_modules"), path.join(layout, "node_modules"));
  }
  rmSync(path.join(server, ".next", "cache"), { recursive: true, force: true });
  copyResolved(path.join(source, ".next", "static"), path.join(server, ".next", "static"));
  mkdirSync(path.join(server, "scripts", "sql"), { recursive: true });
  cpSync(path.join(source, "scripts", "sql", "001_create_phis.pgsql"), path.join(server, "scripts", "sql", "001_create_phis.pgsql"));
  mkdirSync(path.join(server, "dist"), { recursive: true });
  cpSync(path.join(source, "dist", "phis.mjs"), path.join(server, "dist", "phis.mjs"));
  cpSync(path.join(source, "phis.cmd"), path.join(server, "phis.cmd"));
  cpSync(path.join(source, "windows", "phis-cli.cmd"), path.join(layout, "phis.cmd"));
  writeWindowsStaticConfig(source, path.join(layout, "share", "phis-config.json"));
  for (const name of ["LICENSE", "NOTICE", "THIRD-PARTY-NOTICES.md"]) {
    cpSync(path.join(source, name), path.join(layout, name));
  }
  dropForeignBinaries(path.join(server, "node_modules"));
  dropForeignBinaries(path.join(layout, "node_modules"));
  checkForbidden(server);
}

/** Node.js (with npm) and WinSW, downloaded into a directory of their own and put into the layout. */
async function addRuntime(out, layout) {
  const downloads = path.join(out, "downloads");
  mkdirSync(downloads, { recursive: true });
  const zip = await download(NODE_URL, path.join(downloads, `${NODE_ZIP}.zip`), NODE.sha256);
  const winsw = await download(WINSW_URL, path.join(downloads, `WinSW-x64-${WINSW.version}.exe`), WINSW.sha256);

  const extracted = path.join(out, "node-extract");
  rmSync(extracted, { recursive: true, force: true });
  mkdirSync(extracted);
  // Windows' own tar reads zip archives.
  run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", zip, "-C", extracted]);
  const nodeHome = path.join(extracted, NODE_ZIP);
  const nodeTarget = path.join(layout, "node");
  mkdirSync(nodeTarget, { recursive: true });
  for (const name of ["node.exe", "npm", "npm.cmd", "npx", "npx.cmd", "corepack", "corepack.cmd", "node_modules", "LICENSE"]) {
    if (existsSync(path.join(nodeHome, name))) copyResolved(path.join(nodeHome, name), path.join(nodeTarget, name));
  }
  rmSync(extracted, { recursive: true, force: true });
  cpSync(winsw, path.join(layout, "winsw.exe"));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => (RESERVED_PORTS.has(port) ? freePort().then(resolve, reject) : resolve(port)));
    });
  });
}

/**
 * The layout started as the service would start it, with a scratch stage: the CLI loads (an import the
 * layout lacks fails here, as `debian/rules` checks), and the server answers HTTP on a free port.
 */
async function verify(out, layout) {
  const node = path.join(layout, "node", "node.exe");
  const stage = path.join(out, "verify-stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(path.join(stage, "config"), { recursive: true });
  cpSync(path.join(layout, "share", "phis-config.json"), path.join(stage, "config", "phis-config.json"));
  writeFileSync(path.join(stage, "config", "phis-runtime.json"), "{\n}\n");

  const version = execFileSync(node, [path.join(layout, "server", "dist", "phis.mjs"), "--version"], {
    encoding: "utf8",
    env: { ...process.env, PHIS_ROOT: stage, PHIS_APP_ROOT: path.join(layout, "server") },
  }).trim();
  log(`phis --version from the layout: ${version}`);

  const port = await freePort();
  const env = {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    PHIS_ROOT: stage,
    PHIS_APP_ROOT: path.join(layout, "server"),
    NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: createHash("sha256").update(String(Date.now())).digest("base64"),
  };
  const child = spawn(node, [path.join(layout, "server", "server.js")], {
    cwd: path.join(layout, "server"),
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  child.stdout.on("data", (chunk) => void (output += chunk));
  child.stderr.on("data", (chunk) => void (output += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`the server exited with ${child.exitCode}:\n${output}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/operator/login`, { redirect: "manual" });
        log(`the server from the layout answered ${response.status} on port ${port}`);
        return { port, status: response.status };
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    throw new Error(`the server did not answer on port ${port} within 60 s:\n${output}`);
  } finally {
    child.kill();
    await exited;
    rmSync(stage, { recursive: true, force: true });
  }
}

const WIX_MAJOR = 5;
const WIX_INSTALL_HINT = "install the .NET SDK 8 (https://dot.net/v1/dotnet-install.ps1 -Channel 8.0) and then "
  + "WiX with `dotnet tool install --global wix --version 5.0.2`, or set PHIS_WIX to wix.exe";

/** wix.exe: PHIS_WIX, else the PATH, else where `dotnet tool install --global` puts it; null if none. */
function findWix() {
  if (process.env.PHIS_WIX) return existsSync(process.env.PHIS_WIX) ? process.env.PHIS_WIX : null;
  try {
    const found = execFileSync("where.exe", ["wix.exe"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const first = found.split(/\r?\n/u).find(Boolean);
    if (first) return first.trim();
  } catch {
    // not on the PATH
  }
  const tool = path.join(process.env.USERPROFILE ?? "", ".dotnet", "tools", "wix.exe");
  return existsSync(tool) ? tool : null;
}

/**
 * The environment WiX runs in: a .NET tool finds its runtime through `dotnet` on the PATH or DOTNET_ROOT,
 * so a user-local SDK (dotnet-install.ps1's `%LOCALAPPDATA%\dotnet`) is named when neither is set.
 */
function wixEnvironment() {
  const env = { ...process.env };
  if (env.DOTNET_ROOT) return env;
  let onPath = true;
  try {
    execFileSync("where.exe", ["dotnet.exe"], { stdio: "ignore" });
  } catch {
    onPath = false;
  }
  const local = path.join(env.LOCALAPPDATA ?? "", "dotnet");
  if (!onPath && existsSync(path.join(local, "dotnet.exe"))) env.DOTNET_ROOT = local;
  return env;
}

/**
 * The WiX the MSI is built with, checked before the long build: found, running (it needs .NET), version 5,
 * and package.json's version one Windows Installer takes (three numbers, no pre-release). Null when the MSI
 * is left out -- by `--no-msi`, or when no WiX is found and `--msi` was not given.
 */
function resolveWix(options, version) {
  if (options.msi === "skip") return null;
  const executable = findWix();
  if (!executable) {
    const message = `no WiX found for the MSI: ${WIX_INSTALL_HINT}`;
    if (options.msi === "require") throw new Error(message);
    log(`${message}; the MSI is left out`);
    return null;
  }
  if (!/^\d+\.\d+\.\d+$/u.test(version)) {
    throw new Error(`package.json's version ${version} is not one Windows Installer takes (major.minor.patch)`);
  }
  const env = wixEnvironment();
  let wixVersion;
  try {
    wixVersion = execFileSync(executable, ["--version"], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`.trim();
    throw new Error(`${executable} does not run${output ? `: ${output}` : ""} -- is the .NET SDK 8 installed? ${WIX_INSTALL_HINT}`);
  }
  if (Number.parseInt(wixVersion, 10) !== WIX_MAJOR) {
    throw new Error(`${executable} is WiX ${wixVersion}; phis.wxs is written for WiX ${WIX_MAJOR}: ${WIX_INSTALL_HINT}`);
  }
  log(`WiX ${wixVersion} at ${executable}`);
  return { executable, env, version: wixVersion };
}

/**
 * The WiX Util extension in `<out>\.wix\extensions`, where `wix` looks first when run in `<out>`: fetched from
 * NuGet by `wix extension add` when it is not there yet, and kept for the next build.
 */
function ensureWixExtension(wix, out) {
  if (existsSync(path.join(out, ".wix", "extensions", WIX_UTIL_EXTENSION.id, WIX_UTIL_EXTENSION.version))) return;
  run(wix.executable, ["extension", "add", `${WIX_UTIL_EXTENSION.id}/${WIX_UTIL_EXTENSION.version}`], { env: wix.env, cwd: out });
}

/**
 * `windows\phis.wxs` built into `<out>\phis-<version>-x64.msi`, the layout harvested as it is, with the
 * fragment that carries `windows\phis-services.ps1`.
 */
function buildMsi(wix, out, layout, version) {
  const msi = path.join(out, `phis-${version}-x64.msi`);
  const intermediate = path.join(out, "wix-obj");
  rmSync(msi, { force: true });
  rmSync(intermediate, { recursive: true, force: true });
  mkdirSync(intermediate, { recursive: true });
  ensureWixExtension(wix, out);
  const services = path.join(intermediate, "phis-services.wxs");
  writeFileSync(services, renderPhisServicesFragment(readFileSync(path.join(repoRoot, "windows", "phis-services.ps1"), "utf8")));
  run(wix.executable, [
    "build", path.join(repoRoot, "windows", "phis.wxs"), services,
    "-ext", WIX_UTIL_EXTENSION.id,
    "-arch", "x64",
    "-d", `Version=${version}`,
    "-d", `LayoutDir=${layout}`,
    "-intermediatefolder", intermediate,
    "-pdbtype", "none",
    "-o", msi,
  ], { env: wix.env, cwd: out });
  rmSync(intermediate, { recursive: true, force: true });
  log(`MSI ${msi}: ${(lstatSync(msi).size / 1024 / 1024).toFixed(1)} MiB`);
  return msi;
}

async function main() {
  if (process.platform !== "win32") throw new Error("the Windows package is built on Windows");
  const options = parseArgs(process.argv.slice(2));
  const source = path.join(options.out, "src");
  const layout = path.join(options.out, "layout");
  const { version } = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  log(`phis ${version} into ${options.out}`);
  const wix = resolveWix(options, version);
  if (options.msiOnly) {
    if (!existsSync(path.join(layout, "phis.cmd"))) throw new Error(`--msi-only needs the layout ${layout} of an earlier run`);
    buildMsi(wix, options.out, layout, version);
    return;
  }

  if (options.build) build(source);
  assemble(source, layout);
  await addRuntime(options.out, layout);
  const checked = checkLayout(layout);
  log(`layout ${layout}: ${checked.files} files, ${(checked.bytes / 1024 / 1024).toFixed(1)} MiB, no links; `
    + `longest path ${checked.length} characters (${checked.longest})`);
  if (options.verify) await verify(options.out, layout);
  writeFileSync(path.join(options.out, "layout.json"), `${JSON.stringify({ version, node: NODE.version, winsw: WINSW.version, ...checked }, null, 2)}\n`);
  if (wix) buildMsi(wix, options.out, layout, version);
}

main().catch((error) => {
  console.error(`build-windows-package: ${error.message}`);
  process.exit(1);
});
