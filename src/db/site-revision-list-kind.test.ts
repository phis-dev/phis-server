import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const query = vi.fn();
vi.mock("@/lib/db", () => ({ getPool: () => ({ query }), withTransaction: vi.fn() }));

import { listSiteRevisionHistory } from "./site-revisions";

const SCOPE_ROW = {
  id: 7,
  published_revision_id: 1,
  working_draft_revision_id: 2,
  working_module_draft_revision_id: 4,
  published_modules_revision_id: 3,
};

/** The statement text, whether a query went in as a string or as a prepared `{ text }` object. */
function textOf(statement: unknown) {
  return typeof statement === "string" ? statement : String((statement as { text?: string } | null)?.text ?? "");
}

function revisionRow(id: number, flags: number) {
  return {
    id, flags, message: null, meta_json: {}, source_revision_id: null, created_by_user_id: null,
    created_by_label: null, created_at: "2026-01-01T00:00:00Z", saved_at: null, saved_by_label: null,
    tree_json: null,
  };
}

describe("an Area's history by kind", () => {
  beforeEach(() => query.mockReset());

  function answer(rows: ReturnType<typeof revisionRow>[]) {
    query.mockImplementation(async (statement: unknown) => ({
      rows: textOf(statement).includes("site_area_scopes") ? [SCOPE_ROW] : rows,
    }));
  }

  function revisionSql() {
    return query.mock.calls.map((call) => textOf(call[0])).find((sql) => sql.includes("site_area_revisions")) ?? "";
  }

  it("lists structure revisions only for kind area and marks them against the structure pointers", async () => {
    answer([revisionRow(1, 0), revisionRow(2, 1)]);
    const result = await listSiteRevisionHistory(1, {
      kind: "area", areaMask: 1, sourcePreset: { ownerModuleId: "m", presetKey: "p" },
    });
    expect(revisionSql()).toContain("& 8) = 0");
    expect(result.scope).toMatchObject({ kind: "area", publishedRevisionId: 1, workingDraftRevisionId: 2 });
    expect(result.rows.map((row) => [row.kind, row.revisionId, row.isPublished, row.isWorkingDraft])).toEqual([
      ["area", 1, true, false],
      ["area", 2, false, true],
    ]);
  });

  it("lists Module revisions only for kind modules and marks them against the Module pointers", async () => {
    answer([revisionRow(3, 8), revisionRow(4, 9), revisionRow(5, 8)]);
    const result = await listSiteRevisionHistory(1, { kind: "modules", areaMask: 1 });
    expect(revisionSql()).toContain("& 8) <> 0");
    expect(result.scope).toMatchObject({ kind: "modules", publishedRevisionId: 3, workingDraftRevisionId: 4 });
    expect(result.rows.map((row) => [row.kind, row.revisionId, row.isPublished, row.isWorkingDraft])).toEqual([
      ["modules", 3, true, false],
      ["modules", 4, false, true],
      ["modules", 5, false, false],
    ]);
  });
});
