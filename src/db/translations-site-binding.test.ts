import { describe, expect, it, vi } from "vitest";

const query = vi.fn(async (_sql: string, _params: unknown[]) => ({ rows: [] }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getPool: () => ({ query }), withTransaction: vi.fn() }));
vi.mock("@/db/translation-usage", () => ({ notePhiTranslationUse: vi.fn() }));

import { getResolvedSiteMessageFields } from "./translations";

describe("a Page's title and description are read for one Site", () => {
  it("binds the message read to the Site", async () => {
    await getResolvedSiteMessageFields(7, [11, 12], "de");

    const [sql, params] = query.mock.calls[0]!;
    expect(sql).toMatch(/msg\.site_id = \$3/u);
    expect(params).toEqual([[11, 12], "de", 7]);
  });
});
