import { readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/**
 * Below this a compressed copy saves less than the response headers it would change, and a web server
 * compressing live costs nothing worth saving. nginx's `gzip_min_length` in the Site templates is the same.
 */
export const PHI_PRECOMPRESS_MIN_BYTES = 1024;

/**
 * Types worth a compressed copy: text, and the few binary formats that are not compressed already. Fonts
 * in `woff`/`woff2`, images, video and archives are compressed formats; a second pass only costs.
 */
const COMPRESSIBLE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".json",
  ".map",
  ".svg",
  ".txt",
  ".html",
  ".xml",
  ".webmanifest",
  ".wasm",
  ".ttf",
  ".otf",
  ".eot",
  ".ico",
]);

/** Brotli's text mode for the formats that are text; it models UTF-8 and is a little smaller there. */
const TEXT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".css", ".json", ".map", ".svg", ".txt", ".html", ".xml", ".webmanifest"]);

export type PhiPrecompressResult = {
  /** Files that got at least one compressed copy. */
  compressed: number;
  /** Files left alone: too small, not a compressible type, or neither copy came out smaller. */
  skipped: number;
  /** Bytes of the originals that got a copy, and of their `.br` copies (the original where none was smaller). */
  originalBytes: number;
  brotliBytes: number;
};

/**
 * Writes `<file>.br` (Brotli, quality 11) and `<file>.gz` (gzip, level 9) next to every compressible file
 * under `directory`, for a web server to send as they are: nginx `brotli_static`/`gzip_static`, Apache's
 * rewrite to the copy, Caddy's `file_server { precompressed br gzip }` (`phis site config`).
 *
 * Meant for build output whose names change with their content -- Next's `.next/static` -- so a copy is
 * written once, at the highest setting, and never goes stale behind a file that changed. A copy that
 * would not be smaller is not written, and one left from an earlier run is removed, so the web server
 * falls back to the original or to compressing live. The copies are never compressed again, which makes
 * a second run over the same directory write the same files.
 *
 * Links are not followed: a release copies the build as files, and a link would lead out of it.
 */
export async function precompressStaticDirectory(directory: string): Promise<PhiPrecompressResult> {
  // Walked by hand: Node 26's `readdir(…, { recursive: true })` descends into linked directories.
  const files: string[] = [];
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  files.sort();
  const result: PhiPrecompressResult = { compressed: 0, skipped: 0, originalBytes: 0, brotliBytes: 0 };
  // Brotli at quality 11 is CPU-bound; zlib runs it on libuv's pool, so more at once than cores only queues.
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      await precompressFile(file, result);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(availableParallelism(), files.length)) }, worker));
  return result;
}

async function precompressFile(file: string, result: PhiPrecompressResult) {
  const extension = path.extname(file).toLowerCase();
  if (!COMPRESSIBLE_EXTENSIONS.has(extension)) {
    result.skipped += 1;
    return;
  }
  const info = await stat(file);
  if (info.size < PHI_PRECOMPRESS_MIN_BYTES) {
    result.skipped += 1;
    return;
  }
  const content = await readFile(file);
  const [brotliCopy, gzipCopy] = await Promise.all([
    brotli(content, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_MODE]: TEXT_EXTENSIONS.has(extension) ? constants.BROTLI_MODE_TEXT : constants.BROTLI_MODE_GENERIC,
        [constants.BROTLI_PARAM_SIZE_HINT]: content.length,
      },
    }),
    gzipAsync(content, { level: constants.Z_BEST_COMPRESSION }),
  ]);
  const wroteBrotli = await writeCopy(`${file}.br`, brotliCopy, content.length, info);
  const wroteGzip = await writeCopy(`${file}.gz`, gzipCopy, content.length, info);
  if (!wroteBrotli && !wroteGzip) {
    result.skipped += 1;
    return;
  }
  result.compressed += 1;
  result.originalBytes += content.length;
  result.brotliBytes += wroteBrotli ? brotliCopy.length : content.length;
}

/**
 * The copy carries the original's modification time, so `Last-Modified` and nginx's `ETag` do not change
 * with the encoding a client asked for.
 */
async function writeCopy(target: string, copy: Buffer, originalSize: number, original: { atimeMs: number; mtimeMs: number }) {
  if (copy.length >= originalSize) {
    await rm(target, { force: true });
    return false;
  }
  await writeFile(target, copy);
  await utimes(target, original.atimeMs / 1000, original.mtimeMs / 1000);
  return true;
}
