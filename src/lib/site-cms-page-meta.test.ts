import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { applySitePageMetaPatch } from "./site-cms-write-route";

type Input = Parameters<typeof applySitePageMetaPatch>[0];

describe("the message ids a Page write stores", () => {
  const write = (stored: { titleMsgId: number | null; descriptionMsgId: number | null }) =>
    applySitePageMetaPatch({
      siteId: 1,
      sourceLocale: "en",
      pageInput: { page: { titleMsgId: 999, descriptionMsgId: 998 } } as Input["pageInput"],
      basePageTree: { page: stored } as Input["basePageTree"],
    });

  it("are the stored Page's, not the ones the request names", async () => {
    const result = await write({ titleMsgId: 5, descriptionMsgId: 6 });
    expect(result.value.page).toMatchObject({ titleMsgId: 5, descriptionMsgId: 6 });
  });

  it("are none where the stored Page has none", async () => {
    const result = await write({ titleMsgId: null, descriptionMsgId: null });
    expect(result.value.page).toMatchObject({ titleMsgId: null, descriptionMsgId: null });
  });
});
