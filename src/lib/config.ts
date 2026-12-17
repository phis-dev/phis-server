import { statSync } from "node:fs";

import { describePhiBootstrapWindow, type PhiBootstrapWindow } from "./bootstrap-window";
import { logRuntimeEvent } from "./log";
import {
  readPhiRuntimeConfigSync,
  resolvePhiConfigPaths,
  readMergedPhiConfigSync,
  type PhisConfig,
} from "./config-files";

let cachedConfig: PhisConfig | null = null;
let cachedSignature = "";

export function resetPhisConfigCache() {
  cachedConfig = null;
  cachedSignature = "";
}

/** What identifies the state of one config file: path, inode (the CLI writes by rename), size and mtime. */
function fileSignature(file: string) {
  try {
    const stat = statSync(/* turbopackIgnore: true */ file);
    return `${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${file}:missing`;
  }
}

/**
 * The merged configuration. Every call stats `phis-config.json` and `phis-runtime.json` (two cheap calls)
 * and reads them again only when one changed, so a change to either file takes effect without a restart.
 */
export function getPhisConfigSync() {
  const paths = resolvePhiConfigPaths();
  const signature = `${fileSignature(paths.static)}|${fileSignature(paths.runtime)}`;
  if (cachedConfig && signature === cachedSignature) {
    return cachedConfig;
  }

  cachedConfig = readMergedPhiConfigSync();
  cachedSignature = signature;
  return cachedConfig;
}

export async function getPhisConfig() {
  return getPhisConfigSync();
}

/** Whether the setup pages are open now; read uncached from the runtime file (`bootstrap-window.ts`). */
export function isBootstrapEnabled() {
  return readPhiBootstrapWindowSync().state === "open";
}

let lastLoggedState: string | null = null;

/**
 * Whether the setup is open right now, read from the runtime file on every call.
 *
 * Uncached on purpose: the setup must neither open late after `phis setup enable` nor stay open after its
 * end or after `phis setup disable`. The file is a few kilobytes; reading it per setup request costs
 * nothing worth saving.
 *
 * The first answer of a process and every change after it are logged, so the journal says when the setup
 * opened and closed and why.
 */
export function readPhiBootstrapWindowSync(): PhiBootstrapWindow {
  let setupWindow: PhiBootstrapWindow;
  try {
    setupWindow = describePhiBootstrapWindow(readPhiRuntimeConfigSync());
  } catch {
    setupWindow = { state: "closed", reason: "invalid", until: null };
  }
  const key = setupWindow.state === "open"
    ? `open:${setupWindow.until.toISOString()}`
    : `closed:${setupWindow.reason}:${setupWindow.until?.toISOString() ?? ""}`;
  if (key !== lastLoggedState) {
    lastLoggedState = key;
    const open = setupWindow.state === "open";
    logRuntimeEvent(open ? "warn" : "info", open ? "setup.window.open" : "setup.window.closed", {
      message: setupWindow.state === "open"
        ? `The setup pages are open until ${setupWindow.until.toISOString()}.`
        : `The setup pages are closed (${setupWindow.reason}).`,
      area: "setup",
      meta: {
        until: setupWindow.until?.toISOString() ?? null,
        ...(setupWindow.state === "closed" ? { reason: setupWindow.reason } : {}),
      },
    });
  }
  return setupWindow;
}
