import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Run as root, `phis init` and `phis reconcile` hand every file they write in a Site's tree, and every
 * directory they make for one, to the Site's owner -- the owner of the file replaced, else of the Site's
 * root -- so a Site that runs as its own account builds in what they wrote (0.15, H5). Root is stood in
 * for: the uid says 0, and the chowns are recorded rather than made.
 */
const chowns = vi.hoisted(() => [] as Array<{ target: string; uid: number; gid: number }>);
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    chown: async (target: string, uid: number, gid: number) => {
      chowns.push({ target: String(target), uid, gid });
    },
  };
});

const { reconcilePhiSiteScaffold } = await import("./site-scaffold.mts");

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  chowns.length = 0;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function listTree(root: string, directory = root): Promise<Array<{ path: string; directory: boolean }>> {
  const found: Array<{ path: string; directory: boolean }> = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    found.push({ path: full, directory: entry.isDirectory() });
    if (entry.isDirectory()) found.push(...await listTree(root, full));
  }
  return found;
}

describe.runIf(process.platform !== "win32")("a Site's tree written as root", () => {
  it("belongs to the Site's owner, every file and every directory made for one", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "phis-scaffold-owner-"));
    roots.push(parent);
    // The operator made the Site's directory for its account; `init` writes into it as root.
    const root = path.join(parent, "acme");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(root);
    const owner = await stat(root);
    vi.spyOn(process, "getuid").mockReturnValue(0);

    await reconcilePhiSiteScaffold(root, {
      siteKey: "acme",
      packageManager: "pnpm",
      packageVersions: { "@phis/ui": "9.1.2", next: "9.4.1", react: "9.5.0", "react-dom": "9.5.0" },
      runtime: { publicBaseUrl: "https://acme.test", apiBaseUrl: "https://api.acme.test" },
    }, "init");

    const chowned = new Map(chowns.map((entry) => [entry.target.replace(/\.phis-tmp-\d+$/u, ""), entry]));
    const tree = await listTree(root);
    expect(tree.some((entry) => entry.path.endsWith(path.join(".phis", "scaffold-manifest.json")))).toBe(true);
    expect(tree.some((entry) => entry.path.endsWith("package.json"))).toBe(true);
    for (const entry of tree) {
      expect({ path: entry.path, owner: chowned.get(entry.path) && { uid: chowned.get(entry.path)!.uid, gid: chowned.get(entry.path)!.gid } })
        .toEqual({ path: entry.path, owner: { uid: owner.uid, gid: owner.gid } });
    }
    // Nothing outside the Site's tree.
    expect(chowns.every((entry) => entry.target.startsWith(`${root}${path.sep}`))).toBe(true);
  });
});
