import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyPhisAddonSchema, dropPhisAddonSchema } from "./server-addon-schema.mts";
import { getPhisConfigSync } from "@/lib/config";
import { quotePhiIdentifier } from "@/lib/addons/schema-ddl";
import { buildPhisAddonCapabilities } from "@/lib/addons/capabilities";
import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import type { PhisAddonManifestV1 } from "@/lib/addons/contract";

/**
 * Whether paging actually holds, which only PostgreSQL can say.
 *
 * The case worth the database is rows that share a sort value. Ordered by `updated_at` alone, the
 * server may return them in either order, and a page boundary falling between two of them lands
 * differently on each call -- one row on two pages, another on none. Nothing raises, nothing logs, and
 * the caller has no way to tell. Core finishing the order with the primary key is what removes that,
 * and this is where it is demonstrated rather than argued.
 */

const SCHEMA = "phis_addon_pgtest_paging";
const target = {
  schemaName: SCHEMA,
  descriptor: {
    descriptorVersion: 1 as const,
    version: 1,
    tables: [
      {
        name: "offering",
        siteScoped: true,
        columns: [
          { name: "id", type: "identity" as const },
          { name: "title", type: "string" as const, maxLength: 200 },
          { name: "kind", type: "string" as const, maxLength: 64 },
          { name: "updated_at", type: "instant" as const },
        ],
        primaryKey: ["id"],
      },
    ],
  },
};

const manifest = {
  manifestVersion: 1, name: "Test Add-on",
  addonId: "@pgtest/paging",
  packageName: "@pgtest/paging",
  packageVersion: "0.1.0",
  serverAbi: "1",
  capabilities: [],
  serviceProviders: [],
  requiredCoreCapabilities: ["@phis/server/data:v1"],
  apiRoutes: [],
  hooks: [],
  jobs: [],
  settings: [],
  schema: target.descriptor,
  queries: {
    parameters: {
      listing: [{ name: "kind", type: "text", nullable: true }],
      by_title: [],
      sorted: [{ name: "kind", type: "text", nullable: true }],
      among: [{ name: "ids", type: "bigInteger", list: true, nullable: true }],
    },
    queries: [
      {
        kind: "select",
        name: "listing",
        table: "offering",
        columns: ["id", "title", "updated_at"],
        where: {
          kind: "whenPresent",
          parameter: "kind",
          condition: {
            kind: "compare",
            column: "kind",
            operator: "=",
            value: { kind: "parameter", name: "kind" },
          },
        },
        // Every row carries the same instant on purpose, and it comes from NOW() rather than a literal:
        // the tie is one point, and the microseconds a JavaScript Date cannot hold are the other.
        orderBy: [{ column: "updated_at", direction: "desc" }],
        limit: 25,
      },
      {
        kind: "select",
        name: "by_title",
        table: "offering",
        orderBy: [{ column: "title", direction: "asc" }],
        limit: 25,
      },
      // A list a person sorts by its columns: one query, the order chosen per call.
      {
        kind: "select",
        name: "sorted",
        table: "offering",
        columns: ["id", "title", "kind"],
        where: {
          kind: "whenPresent",
          parameter: "kind",
          condition: { kind: "compare", column: "kind", operator: "=", value: { kind: "parameter", name: "kind" } },
        },
        orderings: {
          title: [{ column: "title", direction: "asc" }],
          // Four rows share each kind: the primary key, turned with the rest, decides between them.
          kind: [{ column: "kind", direction: "asc" }],
        },
        defaultOrdering: { key: "title", direction: "asc" },
        limit: 25,
      },
      // A list switched off by null: the filter a listing writes for "only these", or nothing.
      {
        kind: "select",
        name: "among",
        table: "offering",
        columns: ["id", "title"],
        where: {
          kind: "whenPresent",
          parameter: "ids",
          condition: { kind: "in", column: "id", parameter: "ids" },
        },
        orderBy: [{ column: "title", direction: "asc" }],
        limit: 25,
      },
    ],
  },
  migrationVersion: 1,
} as unknown as PhisAddonManifestV1;

let migrationPool: Pool;

describe("paging a declared select", () => {
  let site: PhiTestSite;

  function data() {
    return buildPhisAddonCapabilities({
      manifest,
      manifestDigest: "pgtest-paging",
      siteId: site.id,
      actorUserId: null,
    }).data!;
  }

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("addon-paging");

    const config = getPhisConfigSync().database;
    if (!config?.migrationUri || !config.uri) {
      throw new Error("These tests need database.migrationUri and database.uri.");
    }
    const servingRole = decodeURIComponent(new URL(config.uri).username);
    migrationPool = new Pool({ connectionString: config.migrationUri });
    const client = await migrationPool.connect();
    try {
      await dropPhisAddonSchema(client, SCHEMA);
      await applyPhisAddonSchema(client, target, servingRole);
    } finally {
      client.release();
    }

    const pool = await requirePhiTestDatabase();
    for (const index of [1, 2, 3, 4, 5, 6, 7]) {
      await pool.query(
        `INSERT INTO ${quotePhiIdentifier(SCHEMA)}."offering" (site_id, title, kind, updated_at)
         VALUES ($1, $2, $3, NOW())`,
        [site.id, `row-${index}`, index % 2 === 0 ? "module" : "addon"],
      );
    }
  });

  afterAll(async () => {
    if (migrationPool) {
      const client = await migrationPool.connect();
      try {
        await dropPhisAddonSchema(client, SCHEMA);
      } finally {
        client.release();
      }
      await migrationPool.end();
    }
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  async function readAll(name: string, args: Record<string, string | null>, size: number) {
    const titles: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { rows: readonly { title?: unknown }[]; cursor: string | null } =
        await data().select(name, args, { limit: size, cursor });
      titles.push(...page.rows.map((row) => String(row.title)));
      cursor = page.cursor;
      pages += 1;
      if (pages > 20) {
        throw new Error("Paging did not terminate.");
      }
    } while (cursor);
    return { titles, pages };
  }

  it("walks every row exactly once, although they all share a sort value", async () => {
    const { titles, pages } = await readAll("by_title", {}, 2);
    expect(titles).toEqual(["row-1", "row-2", "row-3", "row-4", "row-5", "row-6", "row-7"]);
    expect(new Set(titles).size).toBe(titles.length);
    expect(pages).toBe(4);
  });

  it("holds when the ordering column is the same instant in every row", async () => {
    const { titles } = await readAll("listing", { kind: null }, 3);
    expect(new Set(titles).size).toBe(7);
  });

  it("carries an instant at full precision, not at what a Date can hold", async () => {
    /*
     * `NOW()` gives microseconds and a JavaScript Date holds milliseconds. A cursor taken from the
     * mapped row is rounded, and then matches neither `=` nor `<` against the value it came from: the
     * next page comes back empty and every row after it is never seen. Nothing raises, nothing logs.
     *
     * So the assertion is not "paging works" but "the second page is not empty" -- that was the shape
     * of the fault, and a listing of two rows read one at a time is the smallest case that shows it.
     */
    const first = await data().select("listing", { kind: null }, { limit: 1 });
    expect(first.rows).toHaveLength(1);
    expect(first.cursor).not.toBeNull();

    const second = await data().select("listing", { kind: null }, { limit: 1, cursor: first.cursor });
    expect(second.rows).toHaveLength(1);
    expect(second.rows[0]!.title).not.toBe(first.rows[0]!.title);
  });

  it("hands back no column of its own making", async () => {
    const page = await data().select("by_title", {}, { limit: 1 });
    expect(Object.keys(page.rows[0]!).some((key) => key.startsWith("__phi"))).toBe(false);
  });

  it("hands back a cursor while there is more, and none on the last page", async () => {
    const first = await data().select("by_title", {}, { limit: 5 });
    expect(first.rows).toHaveLength(5);
    expect(first.cursor).not.toBeNull();

    const second = await data().select("by_title", {}, { limit: 5, cursor: first.cursor });
    expect(second.rows).toHaveLength(2);
    expect(second.cursor).toBeNull();
  });

  it("filters when the parameter is given and does not when it is null", async () => {
    const filtered = await data().select("listing", { kind: "module" }, { limit: 25 });
    expect(filtered.rows).toHaveLength(3);
    const unfiltered = await data().select("listing", { kind: null }, { limit: 25 });
    expect(unfiltered.rows).toHaveLength(7);
  });

  it("filters by a list given to whenPresent, and not at all when the list is null", async () => {
    // A bigInteger list cast as one value meets the array literal and PostgreSQL answers 22P02.
    const all = await data().select("among", { ids: null }, { limit: 25 });
    expect(all.rows).toHaveLength(7);
    const picked = all.rows.slice(0, 2).map((row) => String(row.id));
    const kept = await data().select("among", { ids: picked }, { limit: 25 });
    expect(kept.rows.map((row) => String(row.id)).sort()).toEqual([...picked].sort());
    const none = await data().select("among", { ids: [] }, { limit: 25 });
    expect(none.rows).toHaveLength(0);
  });

  it("narrows a page size beyond the Add-on's own ceiling instead of honouring it", async () => {
    const page = await data().select("by_title", {}, { limit: 1000 });
    expect(page.rows).toHaveLength(7);
  });

  it("refuses a cursor from a different query rather than paging on a foreign order", async () => {
    const first = await data().select("by_title", {}, { limit: 2 });
    await expect(data().select("listing", { kind: null }, { cursor: first.cursor }))
      .rejects.toThrow(/different ordering/);
  });

  describe("in an order the call chooses", () => {
    /** Two pages of four, read on with the first page's cursor in the same order; the second is the last. */
    async function twoPages(ordering: { key: string; direction: "asc" | "desc" } | undefined, kind: string | null = null) {
      const first = await data().select("sorted", { kind }, { limit: 4, ...(ordering ? { ordering } : {}) });
      expect(first.cursor).not.toBeNull();
      const second = await data().select("sorted", { kind }, { limit: 4, cursor: first.cursor, ...(ordering ? { ordering } : {}) });
      expect(second.cursor).toBeNull();
      return [first.rows.map((row) => row.title), second.rows.map((row) => row.title)];
    }

    it("pages over two pages in the declared order and in the same order reversed", async () => {
      expect(await twoPages({ key: "title", direction: "asc" }))
        .toEqual([["row-1", "row-2", "row-3", "row-4"], ["row-5", "row-6", "row-7"]]);
      expect(await twoPages({ key: "title", direction: "desc" }))
        .toEqual([["row-7", "row-6", "row-5", "row-4"], ["row-3", "row-2", "row-1"]]);
    });

    it("breaks the ties of a shared value by the primary key, turned around with the rest", async () => {
      // Odd rows are "addon", even rows "module"; the rows of one kind stand in the order they were added.
      expect(await twoPages({ key: "kind", direction: "asc" }))
        .toEqual([["row-1", "row-3", "row-5", "row-7"], ["row-2", "row-4", "row-6"]]);
      expect(await twoPages({ key: "kind", direction: "desc" }))
        .toEqual([["row-6", "row-4", "row-2", "row-7"], ["row-5", "row-3", "row-1"]]);
    });

    it("reads a call that names no order in the default one", async () => {
      expect(await twoPages(undefined)).toEqual(await twoPages({ key: "title", direction: "asc" }));
    });

    it("keeps the query's filter in every order", async () => {
      const page = await data().select("sorted", { kind: "module" }, { limit: 25, ordering: { key: "title", direction: "desc" } });
      expect(page.rows.map((row) => row.title)).toEqual(["row-6", "row-4", "row-2"]);
      expect(page.cursor).toBeNull();
    });

    it("refuses a cursor read in another of the orders, and an order the query does not declare", async () => {
      const first = await data().select("sorted", { kind: null }, { limit: 2, ordering: { key: "title", direction: "asc" } });
      await expect(data().select("sorted", { kind: null }, { limit: 2, cursor: first.cursor, ordering: { key: "kind", direction: "asc" } }))
        .rejects.toThrow(/different ordering/);
      await expect(data().select("sorted", { kind: null }, { limit: 2, cursor: first.cursor, ordering: { key: "title", direction: "desc" } }))
        .rejects.toThrow(/different ordering/);
      await expect(data().select("sorted", { kind: null }, { ordering: { key: "updated_at", direction: "asc" } }))
        .rejects.toThrow(/declares no ordering "updated_at"/);
      await expect(data().select("by_title", {}, { ordering: { key: "title", direction: "asc" } }))
        .rejects.toThrow(/declares no orderings/);
    });
  });
});
