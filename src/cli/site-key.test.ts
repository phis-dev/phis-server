import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { listPhiStoredPages } from "./page.mts";
import { readPhiTranslationStatus } from "../db/translations-exchange.mts";
import { readPhiTranslationUsage } from "./translations-usage.mts";

describe("--site is read in lower case, as keys are stored", () => {
  it.each([
    ["page list", (pool: Pool) => listPhiStoredPages(pool, { siteKey: " MySite " })],
    ["translations status", (pool: Pool) => readPhiTranslationStatus(pool, { siteKey: " MySite " })],
    ["translations usage", (pool: Pool) => readPhiTranslationUsage(pool, { siteKey: " MySite ", days: 30 })],
  ])("%s", async (_, run) => {
    const query = vi.fn().mockResolvedValue({ rows: [] });

    await expect(run({ query } as unknown as Pool)).rejects.toThrow('No Site has the key "mysite".');
    expect(query.mock.calls[0]?.[1]).toEqual(["mysite"]);
  });
});
