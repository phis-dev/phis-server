/**
 * `phis site well-known set|list|remove`: the files a Site answers under `/.well-known/`
 * (`phis.site_well_known_files`). The same rules as the Site's administration routes (`db/site-well-known.mts`).
 */
import { readFileSync, statSync } from "node:fs";
import os from "node:os";

import type { Pool } from "pg";

import {
  listPhisSiteWellKnownFilesWithDb,
  PHIS_SITE_WELL_KNOWN_MAX_BYTES,
  removePhisSiteWellKnownFileWithDb,
  setPhisSiteWellKnownFileWithDb,
} from "../db/site-well-known.mts";

const TOO_LARGE = `A file is at most ${PHIS_SITE_WELL_KNOWN_MAX_BYTES} bytes.`;

/** `--file <path>`, or `-` for standard input; never read past the limit. */
async function readContent(file: string) {
  if (file !== "-") {
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error(`${file} is not a file.`);
    if (stat.size > PHIS_SITE_WELL_KNOWN_MAX_BYTES) throw new Error(TOO_LARGE);
    return readFileSync(file);
  }
  if (process.stdin.isTTY) throw new Error("--file - reads standard input; pipe the file into it.");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk as Buffer);
    length += bytes.byteLength;
    if (length > PHIS_SITE_WELL_KNOWN_MAX_BYTES) throw new Error(TOO_LARGE);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/** These files prove control of the domain, so a write says who made it. Standard error: never into `--json`. */
function logWrite(event: "site.well_known.set" | "site.well_known.removed", siteKey: string, meta: Record<string, unknown>) {
  console.error(JSON.stringify({
    ts: new Date().toISOString(),
    level: "info",
    service: "cli",
    event,
    siteKey,
    meta: { ...meta, osUser: process.env.SUDO_USER || os.userInfo().username },
  }));
}

export async function runPhisSiteWellKnownCommand(input: {
  action: string | undefined;
  pool: Pool;
  site: { id: number; key: string };
  name: string | undefined;
  file: string | undefined;
  contentType: string | undefined;
  json: boolean;
  printJson: (value: unknown) => void;
}) {
  const { action, pool, site, json } = input;
  if (action === "list") {
    const files = await listPhisSiteWellKnownFilesWithDb(pool, site.id);
    if (json) {
      input.printJson({ ok: true, action: "site.well-known.list", site: site.key, files });
      return;
    }
    if (files.length === 0) console.log(`Site ${site.key} has no .well-known file.`);
    for (const file of files) {
      console.log(`${file.name}  ${file.contentType}  ${file.bytes} bytes  ${file.updatedAt}`);
    }
    return;
  }
  if (action !== "set" && action !== "remove") {
    throw new Error("Unsupported site well-known command; use set, list or remove.");
  }
  if (!input.name) throw new Error("Missing --name.");
  if (action === "remove") {
    const file = await removePhisSiteWellKnownFileWithDb(pool, site.id, input.name);
    if (!file) throw new Error(`Site ${site.key} has no file /.well-known/${input.name}.`);
    logWrite("site.well_known.removed", site.key, { name: file.name });
    if (json) {
      input.printJson({ ok: true, action: "site.well-known.remove", site: site.key, file });
      return;
    }
    console.log(`Removed /.well-known/${file.name} of ${site.key}.`);
    return;
  }
  if (!input.file) throw new Error("Missing --file.");
  const { file, created, sha256 } = await setPhisSiteWellKnownFileWithDb(pool, {
    siteId: site.id,
    name: input.name,
    content: await readContent(input.file),
    contentType: input.contentType,
  });
  logWrite("site.well_known.set", site.key, { name: file.name, bytes: file.bytes, sha256, created });
  if (json) {
    input.printJson({ ok: true, action: "site.well-known.set", site: site.key, file });
    return;
  }
  console.log(`${created ? "Added" : "Replaced"} /.well-known/${file.name} of ${site.key}: ${file.bytes} bytes, ${file.contentType}.`);
}
