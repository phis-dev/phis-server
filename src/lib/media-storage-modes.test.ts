import { readdirSync, statSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PHI_MEDIA_DIRECTORY_MODE, PHI_MEDIA_FILE_MODE } from "./configured-directories.ts";
import { PhisLocalMediaStorageAdapter } from "./media-storage.ts";

/**
 * Local media is the Core's alone: 0750 directories and 0640 files with the service account's group, set as
 * they are written rather than left to the umask -- no web server reads them from disk, and a Site's own
 * account is never in that group (0.15, S3).
 */
function walk(directory: string): Array<{ path: string; directory: boolean; mode: number }> {
  const found = [{ path: directory, directory: true, mode: statSync(directory).mode & 0o7777 }];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else found.push({ path: full, directory: false, mode: statSync(full).mode & 0o7777 });
  }
  return found;
}

describe.runIf(process.platform !== "win32")("the modes of Local media", () => {
  let root: string;
  let umask: number;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phis-media-modes-"));
    umask = process.umask(0o002);
  });

  afterEach(async () => {
    process.umask(umask);
    await rm(root, { recursive: true, force: true });
  });

  it("are 0750 and 0640 below the root, written, copied and written over", async () => {
    const adapter = new PhisLocalMediaStorageAdapter({ rootDir: root, storageKeyPrefix: "sites" });
    await adapter.putObject({ storageKey: "sites/demo/a1/original", body: Buffer.from("a"), contentType: "text/plain" });
    await adapter.copyObject({ sourceKey: "sites/demo/a1/original", targetKey: "sites/demo/b2/copy", contentType: "text/plain" });
    const original = path.join(root, "sites/demo/a1/original");
    await chmod(original, 0o666);
    await adapter.putObject({ storageKey: "sites/demo/a1/original", body: Buffer.from("again"), contentType: "text/plain" });
    await writeFile(path.join(root, "probe"), "");

    const below = walk(root).filter((entry) => entry.path !== root && entry.path !== path.join(root, "probe"));
    expect(below.length).toBeGreaterThan(5);
    for (const entry of below) {
      expect({ path: entry.path, mode: entry.mode })
        .toEqual({ path: entry.path, mode: entry.directory ? PHI_MEDIA_DIRECTORY_MODE : PHI_MEDIA_FILE_MODE });
    }
  });
});
