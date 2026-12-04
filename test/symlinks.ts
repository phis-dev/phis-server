import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Whether this process may create a link to a file. Always on Linux and macOS. Windows allows it only with
 * administrator rights or Developer Mode (EPERM otherwise), and a link to a file cannot be a junction, so a
 * test that needs one runs only where this is true. A link to a directory needs no rights there: use
 * `symlink(target, path, "junction")`.
 */
export const CAN_LINK_FILES = (() => {
  const directory = mkdtempSync(path.join(tmpdir(), "phis-symlink-probe-"));
  try {
    writeFileSync(path.join(directory, "target"), "");
    symlinkSync(path.join(directory, "target"), path.join(directory, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
})();
