import { describe, expect, it } from "vitest";

import { readPhisCdnImportHost } from "../lib/cdn-core.ts";
import { runPhisCdnCommand, type FlagMap, type PhisCdnCommandDeps } from "./cdn.mts";

/** A pool that holds one Site with a CDN and its `import_hosts`, answering the three statements the command runs. */
function fakeDeps(hosts: string[], options: { cdn?: boolean } = {}) {
  const state = { hosts: [...hosts] };
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("FROM phis.sites")) return { rows: [{ id: 7, key: "acme" }], rowCount: 1 };
      if (sql.includes("FROM phis.site_cdns")) {
        return options.cdn === false
          ? { rows: [], rowCount: 0 }
          : {
            rows: [{
              site_id: 7, storage_profile_id: 1, public_base_url: "https://cdn.example.com",
              private_storage_profile_id: null, signing_secret_reference: null, import_hosts: [...state.hosts],
            }],
            rowCount: 1,
          };
      }
      if (sql.includes("UPDATE phis.site_cdns SET import_hosts")) {
        // One statement per change: the guard in its WHERE decides whether a row is touched.
        const host = params[1] as string;
        const adding = sql.includes("array_append");
        if (adding === state.hosts.includes(host)) return { rows: [], rowCount: 0 };
        state.hosts = adding ? [...state.hosts, host] : state.hosts.filter((entry) => entry !== host);
        return { rows: [{ import_hosts: [...state.hosts] }], rowCount: 1 };
      }
      throw new Error(`unexpected statement: ${sql}`);
    },
  };
  return { state, deps: { root: "/nowhere", pool, readSecret: async () => "" } as unknown as PhisCdnCommandDeps };
}

const flags = (): FlagMap => new Map<string, string | boolean>([["site", "acme"]]);
const run = (deps: PhisCdnCommandDeps, args: string[]) => runPhisCdnCommand(deps, "import-hosts", flags(), args);

describe("phis cdn import-hosts", () => {
  it("adds a host once and lists the hosts sorted", async () => {
    const { deps, state } = fakeDeps(["objects.githubusercontent.com"]);
    expect(await run(deps, ["add", "github.com"])).toMatchObject({
      action: "cdn.import-hosts.add", site: "acme", host: "github.com", changed: true,
      hosts: ["github.com", "objects.githubusercontent.com"],
    });
    expect(state.hosts).toEqual(["objects.githubusercontent.com", "github.com"]);
    expect(await run(deps, ["add", "github.com"])).toMatchObject({ changed: false });
    expect(await run(deps, ["list"])).toEqual({
      ok: true, action: "cdn.import-hosts.list", site: "acme", hosts: ["github.com", "objects.githubusercontent.com"],
    });
  });

  it("removes a host, and says so when it was not there", async () => {
    const { deps, state } = fakeDeps(["github.com", "objects.githubusercontent.com"]);
    expect(await run(deps, ["remove", "github.com"])).toMatchObject({ action: "cdn.import-hosts.remove", changed: true, hosts: ["objects.githubusercontent.com"] });
    expect(state.hosts).toEqual(["objects.githubusercontent.com"]);
    expect(await run(deps, ["remove", "github.com"])).toMatchObject({ changed: false });
  });

  it("refuses what is no host name, a missing host, an unknown verb and a Site without a CDN", async () => {
    const { deps } = fakeDeps([]);
    for (const bad of ["GitHub.com", "https://github.com", "github.com:443", "github.com/x", "*.github.com", "localhost"]) {
      await expect(run(deps, ["add", bad])).rejects.toThrow(/not a host name/u);
    }
    await expect(run(deps, ["add"])).rejects.toThrow(/takes one host/u);
    await expect(run(deps, ["list", "github.com"])).rejects.toThrow(/takes no host/u);
    await expect(run(deps, ["bogus"])).rejects.toThrow(/Unknown import-hosts command/u);
    await expect(run(fakeDeps([], { cdn: false }).deps, ["list"])).rejects.toThrow(/has no CDN/u);
  });
});

describe("readPhisCdnImportHost", () => {
  it("takes lowercase host names only", () => {
    expect(readPhisCdnImportHost(" release-assets.githubusercontent.com ")).toBe("release-assets.githubusercontent.com");
    expect(readPhisCdnImportHost("Github.com")).toBeNull();
    expect(readPhisCdnImportHost("github")).toBeNull();
  });
});
