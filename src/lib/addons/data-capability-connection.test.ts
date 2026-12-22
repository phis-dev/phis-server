import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhisAddonManifestV1 } from "./contract.ts";

const mocks = vi.hoisted(() => ({ getPool: vi.fn() }));

vi.mock("@/lib/db", async () => {
  const { withPoolTransaction } = await import("@/lib/db-transaction");
  return {
    getPool: mocks.getPool,
    withTransaction: (body: Parameters<typeof withPoolTransaction>[1]) => withPoolTransaction(mocks.getPool(), body),
  };
});

import { readEffectiveGroupMembershipFlags } from "@/db/site-groups";
import { buildPhisAddonDataCapability } from "./data-capability";

/*
 * A transaction holds one of the pool's connections. A question asked about it on a second one waits for
 * a connection that, with enough such requests, none of them will ever give back.
 */

const manifest = {
  addonId: "@unit/connection",
  schema: {
    descriptorVersion: 1,
    version: 1,
    tables: [{
      name: "note", siteScoped: true, groupScoped: true,
      columns: [{ name: "id", type: "identity" }, { name: "title", type: "string", maxLength: 200 }],
      primaryKey: ["id"],
    }],
  },
  queries: {
    parameters: { add: [{ name: "group", type: "integer" }, { name: "title", type: "text" }] },
    queries: [{
      kind: "insert", name: "add", table: "note", groupParameter: "group",
      values: [{ column: "title", value: { kind: "parameter", name: "title" } }],
      requires: [{ role: "staff" }],
    }],
  },
} as unknown as PhisAddonManifestV1;

beforeEach(() => {
  mocks.getPool.mockReset();
});

describe("authority asked inside a data transaction", () => {
  it("is handed the transaction's client, and nothing outside one", async () => {
    const client = { query: vi.fn(async () => ({ rows: [{ id: 1 }], rowCount: 1 })), release: vi.fn() };
    mocks.getPool.mockReturnValue({
      query: vi.fn(async () => ({ rows: [{ id: 1 }], rowCount: 1 })),
      connect: vi.fn(async () => client),
    });
    const meets = vi.fn(async (_requirement: unknown, _db?: unknown) => true);
    const mayUseGroup = vi.fn(async (_groupId: unknown, _db?: unknown) => true);
    const data = buildPhisAddonDataCapability({
      manifest, manifestDigest: "unit-connection", siteId: 1, actorUserId: 7,
      mayActOnRow: async () => false, mayUseGroup, meets, caller: true,
      resolveOwner: async () => null, unauthenticated: false,
    });
    await data.transaction(async (tx) => tx.insert("add", { group: 3, title: "a" }));
    expect(meets.mock.calls[0]![1]).toBe(client);
    expect(mayUseGroup.mock.calls[0]![1]).toBe(client);
    await data.insert("add", { group: 3, title: "b" });
    expect(meets.mock.calls[1]![1]).toBeUndefined();
    expect(mayUseGroup.mock.calls[1]![1]).toBeUndefined();
  });

  it("lets one transaction hold the group flags it read, and nothing outside one", async () => {
    const client = { query: vi.fn(async () => ({ rows: [{ id: 1 }], rowCount: 1 })), release: vi.fn() };
    mocks.getPool.mockReturnValue({
      query: vi.fn(async () => ({ rows: [{ id: 1 }], rowCount: 1 })),
      connect: vi.fn(async () => client),
    });
    const mayUseGroup = vi.fn(async (_groupId: unknown, _db?: unknown, _held?: Map<number, Promise<number>>) => true);
    const data = buildPhisAddonDataCapability({
      manifest, manifestDigest: "unit-connection", siteId: 1, actorUserId: 7,
      mayActOnRow: async () => false, mayUseGroup, meets: async () => true, caller: true,
      resolveOwner: async () => null, unauthenticated: false,
    });
    for (let round = 0; round < 2; round += 1) {
      await data.transaction(async (tx) => {
        await tx.insert("add", { group: 3, title: "a" });
        await tx.insert("add", { group: 3, title: "b" });
      });
    }
    await data.insert("add", { group: 3, title: "c" });
    const held = mayUseGroup.mock.calls.map((call) => call[2]);
    expect(held[0]).toBeInstanceOf(Map);
    expect(held[1]).toBe(held[0]);
    expect(held[2]).not.toBe(held[0]);
    expect(held[4]).toBeUndefined();
  });

  it("reads a group membership on the client it is given, never on the pool", async () => {
    mocks.getPool.mockImplementation(() => {
      throw new Error("a second connection was asked for");
    });
    const query = vi.fn(async (text: unknown) => String(typeof text === "string" ? text : (text as { text: string }).text)
      .includes("FROM phis.site_groups\n     WHERE site_id = $1 AND id = $2")
      ? { rows: [{ id: 3, site_id: 1, provider_id: "@phis/server/core", key: "g", name: "G", kind: 0, flags: 0, retired_at: null }] }
      : { rows: [] });
    await expect(readEffectiveGroupMembershipFlags(1, 3, 7, undefined, { query } as never)).resolves.toBe(0);
    expect(query.mock.calls.length).toBeGreaterThan(1);
  });
});
