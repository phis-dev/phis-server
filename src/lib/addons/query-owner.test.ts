import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhisAddonManifestV1, PhisAddonQueryCatalog, PhisAddonSchemaDescriptor } from "./contract.ts";

const mocks = vi.hoisted(() => ({ getPool: vi.fn() }));

vi.mock("@/lib/db", async () => {
  const { withPoolTransaction } = await import("@/lib/db-transaction");
  return {
    getPool: mocks.getPool,
    withTransaction: (body: Parameters<typeof withPoolTransaction>[1]) => withPoolTransaction(mocks.getPool(), body),
  };
});

import { validatePhisAddonManifestAccess } from "@phis/contracts/levels";

import { buildPhisAddonDataCapability } from "./data-capability";
import { phisAddonOwnerHandovers, validatePhisAddonQueryCatalog } from "./query-descriptor.ts";
import { compilePhisAddonQueries } from "./query-sql.ts";

/*
 * An insert that names the row's owner (`ownerParameter`, `ownerDuty`; contracts 0.12): staff acting for a
 * customer write a row that is the customer's, the caller stays who acted. What the manifest check refuses,
 * the statement it compiles to, and what Core refuses when it runs -- without a caller, without the duty,
 * with a subject that is no enabled member of the Site.
 */

const schema: PhisAddonSchemaDescriptor = {
  descriptorVersion: 1,
  version: 1,
  tables: [
    {
      name: "orders", siteScoped: true, ownerScoped: true,
      columns: [{ name: "id", type: "identity" }, { name: "note", type: "string", maxLength: 200 }],
      primaryKey: ["id"],
    },
    {
      name: "drafts", siteScoped: true,
      columns: [{ name: "id", type: "identity" }, { name: "note", type: "string", maxLength: 200 }],
      primaryKey: ["id"],
    },
  ],
};

const insertFor = { kind: "insert" as const, name: "order_for", table: "orders", values: [{ column: "note", value: { kind: "parameter" as const, name: "note" } }],
  ownerParameter: "customer", ownerDuty: { ladder: "@unit/owner" as const, duty: 0 as const } };

const catalog: PhisAddonQueryCatalog = {
  parameters: { order_for: [{ name: "customer", type: "text" }, { name: "note", type: "text" }] },
  queries: [insertFor],
};

function issuesOf(query: Record<string, unknown>, parameters: unknown[] = [{ name: "customer", type: "text" }, { name: "note", type: "text" }], dutyBits = [0]) {
  const issues: string[] = [];
  const queries = { parameters: { [String(query.name)]: parameters }, queries: [query] };
  validatePhisAddonQueryCatalog(queries, schema, "queries", issues);
  // The conditions themselves are the contract reader's, run on the whole manifest as Core runs it.
  issues.push(...validatePhisAddonManifestAccess({
    addonId: "@unit/owner", name: "Owner", sourceLocale: "en", schema, queries, levels: 15,
    levelDescriptions: { member: "Read.", author: "Add.", editor: "Change.", manager: "Manage." },
    duties: dutyBits.map((bit) => ({ bit, label: `Duty ${bit}`, description: "A duty." })),
  }));
  return issues;
}

describe("an insert naming the row's owner, as the manifest check reads it", () => {
  it("is accepted with a text parameter and a declared duty, and listed for the operator", () => {
    expect(issuesOf(insertFor)).toEqual([]);
    expect(phisAddonOwnerHandovers(catalog)).toEqual([{ query: "order_for", table: "orders", ownerParameter: "customer", ownerDuty: { ladder: "@unit/owner", duty: 0 } }]);
  });

  it("is refused with only one of the two fields", () => {
    const { ownerDuty: _duty, ...withoutDuty } = insertFor;
    const { ownerParameter: _parameter, ...withoutParameter } = insertFor;
    expect(issuesOf(withoutDuty).join(" ")).toMatch(/ownerParameter and ownerDuty come together/u);
    expect(issuesOf(withoutParameter).join(" ")).toMatch(/ownerParameter and ownerDuty come together/u);
  });

  it("is refused together with the Add-on's own authority", () => {
    expect(issuesOf({ ...insertFor, authority: "addon" }).join(" ")).toMatch(/runs under the caller's authority, never the Add-on's/u);
  });

  it("is refused on a table that has no owner, and on anything but an insert", () => {
    expect(issuesOf({ ...insertFor, table: "drafts" }).join(" ")).toMatch(/needs an ownerScoped table/u);
    expect(issuesOf({ kind: "delete", name: "order_for", table: "orders", idParameter: "id", ownerParameter: "customer", ownerDuty: { ladder: "@unit/owner", duty: 0 } },
      [{ name: "id", type: "bigInteger" }, { name: "customer", type: "text" }]).join(" ")).toMatch(/are for an insert/u);
  });

  it("is refused for a duty the manifest does not declare", () => {
    expect(issuesOf(insertFor, undefined, [1]).join(" ")).toMatch(/is not a duty bit/u);
  });

  it("is refused for a parameter that is undeclared, not text, nullable or a list", () => {
    expect(issuesOf({ ...insertFor, ownerParameter: "nobody" }).join(" ")).toMatch(/must name a declared parameter/u);
    for (const customer of [{ name: "customer", type: "integer" }, { name: "customer", type: "text", nullable: true }, { name: "customer", type: "text", list: true }]) {
      expect(issuesOf(insertFor, [customer, { name: "note", type: "text" }]).join(" ")).toMatch(/neither nullable nor a list/u);
    }
  });
});

describe("compiling it", () => {
  it("writes the owner from Core's resolution and the creator as the caller", () => {
    const query = compilePhisAddonQueries("phis_addon_unit_shop", schema, catalog).get("order_for")!;
    expect(query.sql).toContain('("site_id", "owner_user_id", "created_by_user_id", "note")');
    expect(query.bindings.slice(0, 3)).toEqual([{ from: "site" }, { from: "owner" }, { from: "actor" }]);
  });
});

const manifest = { addonId: "@unit/owner", schema, queries: catalog } as unknown as PhisAddonManifestV1;

function capability(input: { caller?: boolean; meets?: boolean; owner?: number | null } = {}) {
  return buildPhisAddonDataCapability({
    manifest, manifestDigest: "unit-owner", siteId: 1, actorUserId: input.caller === false ? null : 7,
    mayActOnRow: async () => false, mayUseGroup: async () => false, meets: async () => input.meets ?? true,
    caller: input.caller ?? true, resolveOwner: async (subject) => (subject === "sub_customer" ? (input.owner === undefined ? 42 : input.owner) : null),
    unauthenticated: false,
  });
}

describe("running it", () => {
  let query: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    query = vi.fn(async () => ({ rows: [{ id: 1 }], rowCount: 1 }));
    mocks.getPool.mockReturnValue({ query, connect: vi.fn() });
  });

  it("writes the customer as the owner and the caller as the creator", async () => {
    await expect(capability().insert("order_for", { customer: "sub_customer", note: "by phone" })).resolves.toEqual({ id: 1 });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![1]).toEqual([1, 42, 7, "by phone"]);
  });

  it("is refused without a person acting: a job, an event handler or a hook", async () => {
    await expect(capability({ caller: false }).insert("order_for", { customer: "sub_customer", note: "x" })).rejects.toThrow(/no person acting/u);
    expect(query).not.toHaveBeenCalled();
  });

  it("is refused to a caller without the named duty", async () => {
    await expect(capability({ meets: false }).insert("order_for", { customer: "sub_customer", note: "x" })).rejects.toThrow(/needs duty 0 on @unit\/owner/u);
    expect(query).not.toHaveBeenCalled();
  });

  it("is refused for a subject that is nobody, or no enabled member of the Site", async () => {
    await expect(capability().insert("order_for", { customer: "sub_stranger", note: "x" })).rejects.toThrow(/no enabled member/u);
    await expect(capability({ owner: null }).insert("order_for", { customer: "sub_customer", note: "x" })).rejects.toThrow(/no enabled member/u);
    expect(query).not.toHaveBeenCalled();
  });
});
