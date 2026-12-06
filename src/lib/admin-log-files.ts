import "server-only";

import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";

/*
 * The admin log read from files rather than from the journal: where the Core runs as no systemd unit -- a
 * Windows service, whose wrapper writes the process's output into a log directory -- the records it and the
 * Sites wrote are one JSON line each in a file, and its rotated predecessors beside it.
 *
 * Only the reading lives here: which files, their lines from the newest backwards, one line by its offset,
 * and the time bounds the admin log asks with. What a line means is `admin-logs.ts`'s.
 */

/** A line longer than this is not a record anyone wrote; it is skipped rather than held in memory whole. */
const PHI_LOG_FILE_MAX_LINE_BYTES = 8 * 1024 * 1024;

/** What one read from the end of a file takes; a line longer than this is put together from several. */
const PHI_LOG_FILE_CHUNK_BYTES = 64 * 1024;

/**
 * Whether a file in a named log directory is a log: `core.log`, a rotated `core.log.1` or `core.out.1.log`,
 * and the `.old` a wrapper leaves when it rolls by renaming. A compressed predecessor (`core.log.2.gz`) is
 * not read: what it holds is past any period the admin log offers.
 */
function isPhiLogFileName(name: string) {
  return /\.log(?:\.\d+)?$/u.test(name) || /\.old$/u.test(name);
}

/**
 * Whether `name` is a rotated predecessor of `file`: `<file>.old`, or the file's name with one number put in
 * at a dot -- `core.log.1` (logrotate), `core.1.log`, and `phis-prod.1.out.log` (WinSW's roll-by-size).
 */
function isPhiRotatedSibling(file: string, name: string) {
  const base = path.basename(file);
  if (name === base) return false;
  return name === `${base}.old` || name.replace(/\.\d+(?=\.|$)/u, "") === base;
}

/**
 * The files `PHIS_ADMIN_LOG_FILES` names, resolved: a comma-separated list of files and directories. A
 * directory stands for the log files in it (not below it); a file for itself and its rotated predecessors.
 * An entry that does not exist is no error -- a Site that never ran has written no log yet -- but a list
 * that yields no file at all is, because the admin log would then say "nothing happened" about a path
 * that is wrong.
 */
export async function resolvePhiAdminLogFiles(spec: string): Promise<string[]> {
  const entries = spec.split(",").map((entry) => entry.trim()).filter(Boolean);
  const files = new Set<string>();
  for (const entry of entries) {
    const resolved = path.resolve(entry);
    const info = await stat(resolved).catch(() => null);
    if (info?.isDirectory()) {
      for (const name of await readdir(resolved)) {
        if (!isPhiLogFileName(name)) continue;
        const file = path.join(resolved, name);
        if ((await stat(file).catch(() => null))?.isFile()) files.add(file);
      }
      continue;
    }
    if (info?.isFile()) files.add(resolved);
    const directory = path.dirname(resolved);
    for (const name of await readdir(directory).catch(() => [] as string[])) {
      if (!isPhiRotatedSibling(resolved, name)) continue;
      const file = path.join(directory, name);
      if ((await stat(file).catch(() => null))?.isFile()) files.add(file);
    }
  }
  if (files.size === 0) {
    throw new Error(`PHIS_ADMIN_LOG_FILES names no log file that exists: ${entries.join(", ") || "(empty)"}.`);
  }
  return [...files].sort();
}

export type PhiLogFileLine = { line: string; offset: number };

/**
 * The lines of a file from the last to the first, each with the byte offset it starts at, read in chunks
 * from the end: a reader that wants the newest thousand records of a large file reads what they take and
 * stops. A last line without its newline -- one being written right now -- is handed over as it is; it
 * does not parse, and the reader skips it.
 */
export async function* readPhiLogFileLinesBackward(file: string): AsyncGenerator<PhiLogFileLine> {
  const handle = await open(file, "r");
  try {
    let position = (await handle.stat()).size;
    // The bytes after the last newline seen so far, that is the end of the line being put together.
    let tail: Buffer[] = [];
    let tailBytes = 0;
    let oversized = false;
    while (position > 0) {
      const size = Math.min(PHI_LOG_FILE_CHUNK_BYTES, position);
      position -= size;
      const chunk = Buffer.alloc(size);
      await handle.read(chunk, 0, size, position);
      let end = size;
      for (let index = size - 1; index >= 0; index -= 1) {
        if (chunk[index] !== 0x0a) continue;
        const piece = chunk.subarray(index + 1, end);
        const offset = position + index + 1;
        if (!oversized && tailBytes + piece.length <= PHI_LOG_FILE_MAX_LINE_BYTES) {
          const line = Buffer.concat([piece, ...tail]).toString("utf8");
          if (line.trim()) yield { line, offset };
        }
        tail = [];
        tailBytes = 0;
        oversized = false;
        end = index;
      }
      const rest = chunk.subarray(0, end);
      if (!oversized && tailBytes + rest.length <= PHI_LOG_FILE_MAX_LINE_BYTES) {
        // Copied: `rest` is a view into a chunk the next round no longer keeps.
        tail.unshift(Buffer.from(rest));
        tailBytes += rest.length;
      } else {
        tail = [];
        tailBytes = 0;
        oversized = true;
      }
    }
    if (!oversized && tailBytes > 0) {
      const line = Buffer.concat(tail).toString("utf8");
      if (line.trim()) yield { line, offset: 0 };
    }
  } finally {
    await handle.close();
  }
}

/** The one line that starts at `offset`, or null where the file is shorter or the line is too long to be a record. */
export async function readPhiLogFileLineAt(file: string, offset: number): Promise<string | null> {
  const handle = await open(file, "r");
  try {
    const size = (await handle.stat()).size;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) return null;
    const pieces: Buffer[] = [];
    let position = offset;
    let bytes = 0;
    while (position < size && bytes <= PHI_LOG_FILE_MAX_LINE_BYTES) {
      const chunk = Buffer.alloc(Math.min(PHI_LOG_FILE_CHUNK_BYTES, size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
      if (newline >= 0) {
        pieces.push(chunk.subarray(0, newline));
        bytes += newline;
        break;
      }
      pieces.push(chunk.subarray(0, bytesRead));
      bytes += bytesRead;
      position += bytesRead;
    }
    return bytes > PHI_LOG_FILE_MAX_LINE_BYTES ? null : Buffer.concat(pieces).toString("utf8");
  } finally {
    await handle.close();
  }
}

const PHI_LOG_TIME_UNITS_MS: Record<string, number> = {
  s: 1_000, sec: 1_000, second: 1_000, seconds: 1_000,
  m: 60_000, min: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};

/**
 * A time bound as the admin log sends it, in milliseconds: what journalctl's `--since` reads, as far as the
 * admin log uses it -- `<n> <unit> ago` (the period selector's `1 hour ago` to `30 days ago`), `now`,
 * `today`, `yesterday`, an ISO 8601 time and `YYYY-MM-DD HH:MM[:SS]` in local time. Anything else is
 * refused by name rather than read as "no bound", which would show the whole log for a typo.
 */
export function parsePhiLogTimeBound(value: string, now = Date.now()): number {
  const text = value.trim().toLowerCase();
  const relative = /^(\d+)\s*([a-z]+)\s+ago$/u.exec(text);
  if (relative && PHI_LOG_TIME_UNITS_MS[relative[2]!] !== undefined) {
    return now - Number(relative[1]) * PHI_LOG_TIME_UNITS_MS[relative[2]!]!;
  }
  if (text === "now") return now;
  if (text === "today" || text === "yesterday") {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    return midnight.getTime() - (text === "yesterday" ? 86_400_000 : 0);
  }
  if (/^\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?$/u.test(text)) {
    const parsed = Date.parse(value.trim().replace(" ", "T"));
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new Error(`"${value}" is no time the log can be read from: use "<n> hours ago", "<n> days ago" or an ISO 8601 time.`);
}
