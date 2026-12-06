import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { PHI_PRECOMPRESS_MIN_BYTES, precompressStaticDirectory } from "./static-precompress.mts";

const roots: string[] = [];

async function staticRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "phis-precompress-"));
  roots.push(root);
  await mkdir(path.join(root, "chunks"), { recursive: true });
  await mkdir(path.join(root, "media"), { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Text that compresses, as a build chunk does. */
function chunk(size: number) {
  const line = "export const value = function value(argument) { return argument + 1; };\n";
  return line.repeat(Math.ceil(size / line.length)).slice(0, size);
}

async function listNames(root: string) {
  return (await readdir(root, { recursive: true })).map((name) => name.split(path.sep).join("/")).sort();
}

describe("precompressing a static build directory", () => {
  it("writes a Brotli and a gzip copy beside every compressible file that decode to the original", async () => {
    const root = await staticRoot();
    const script = chunk(20_000);
    await writeFile(path.join(root, "chunks/app.js"), script);
    await writeFile(path.join(root, "chunks/app.css"), chunk(4_000));

    const result = await precompressStaticDirectory(root);

    expect(result.compressed).toBe(2);
    expect(brotliDecompressSync(await readFile(path.join(root, "chunks/app.js.br"))).toString()).toBe(script);
    expect(gunzipSync(await readFile(path.join(root, "chunks/app.js.gz"))).toString()).toBe(script);
    expect((await stat(path.join(root, "chunks/app.js.br"))).size).toBeLessThan(script.length);
    await stat(path.join(root, "chunks/app.css.br"));
    await stat(path.join(root, "chunks/app.css.gz"));
    // Brotli at its highest setting beats gzip at its highest on text.
    expect((await stat(path.join(root, "chunks/app.js.br"))).size).toBeLessThan((await stat(path.join(root, "chunks/app.js.gz"))).size);
    // The copy keeps the original's time, so Last-Modified does not depend on the encoding.
    expect(Math.trunc((await stat(path.join(root, "chunks/app.js.br"))).mtimeMs)).toBe(Math.trunc((await stat(path.join(root, "chunks/app.js"))).mtimeMs));
  });

  it("leaves small files and formats that are compressed already alone", async () => {
    const root = await staticRoot();
    await writeFile(path.join(root, "chunks/tiny.js"), chunk(PHI_PRECOMPRESS_MIN_BYTES - 1));
    await writeFile(path.join(root, "media/font.woff2"), chunk(8_000));
    await writeFile(path.join(root, "media/photo.png"), chunk(8_000));

    const result = await precompressStaticDirectory(root);

    expect(result).toMatchObject({ compressed: 0, skipped: 3 });
    expect(await listNames(root)).toEqual(["chunks", "chunks/tiny.js", "media", "media/font.woff2", "media/photo.png"]);
  });

  it("writes no copy that would not be smaller, and removes one an earlier run left", async () => {
    const root = await staticRoot();
    // Random bytes do not compress; both copies would come out a few bytes larger.
    await writeFile(path.join(root, "chunks/noise.wasm"), randomBytes(4_000));
    await writeFile(path.join(root, "chunks/noise.wasm.br"), "stale");

    await precompressStaticDirectory(root);

    expect(await listNames(root)).toEqual(["chunks", "chunks/noise.wasm", "media"]);
  });

  it("writes the same files when it runs again, and never compresses a copy", async () => {
    const root = await staticRoot();
    await writeFile(path.join(root, "chunks/app.js"), chunk(20_000));
    await writeFile(path.join(root, "chunks/tiny.js"), chunk(100));

    await precompressStaticDirectory(root);
    const first = await listNames(root);
    const firstCopy = await readFile(path.join(root, "chunks/app.js.br"));
    const second = await precompressStaticDirectory(root);

    expect(await listNames(root)).toEqual(first);
    expect(first).toEqual(["chunks", "chunks/app.js", "chunks/app.js.br", "chunks/app.js.gz", "chunks/tiny.js", "media"]);
    expect(await readFile(path.join(root, "chunks/app.js.br"))).toEqual(firstCopy);
    expect(second.compressed).toBe(1);
  });

  it("does not follow links out of the directory", async () => {
    const root = await staticRoot();
    const outside = await staticRoot();
    await writeFile(path.join(outside, "chunks/elsewhere.js"), chunk(20_000));
    await symlink(path.join(outside, "chunks"), path.join(root, "linked"));

    await precompressStaticDirectory(root);

    expect(await listNames(outside)).toEqual(["chunks", "chunks/elsewhere.js", "media"]);
  });
});
