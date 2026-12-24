import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ stored: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/db/site-pages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db/site-pages")>()),
  readSitePageMetaMessageIds: mocks.stored,
}));

import { applySitePageMetaPatch } from "./site-cms-write-route";

type Input = Parameters<typeof applySitePageMetaPatch>[0];

describe("the message ids a Page write stores", () => {
  const write = (stored: { titleMsgId: number | null; descriptionMsgId: number | null }) => {
    mocks.stored.mockResolvedValue(stored);
    return applySitePageMetaPatch({
      siteId: 1,
      sourceLocale: "en",
      pageInput: { areaMask: 1, path: "/x", page: { titleMsgId: 999, descriptionMsgId: 998 } } as Input["pageInput"],
    });
  };

  it("are the stored Page's, not the ones the request names", async () => {
    const result = await write({ titleMsgId: 5, descriptionMsgId: 6 });
    expect(result.value.page).toMatchObject({ titleMsgId: 5, descriptionMsgId: 6 });
  });

  it("are none where the stored Page has none", async () => {
    const result = await write({ titleMsgId: null, descriptionMsgId: null });
    expect(result.value.page).toMatchObject({ titleMsgId: null, descriptionMsgId: null });
  });
});
