import { describe, expect, it } from "vitest";

import { insertPhiSite, updatePhiCliSite } from "../../db/cli-sites.mts";
import { readPhiSiteName } from "./site-name.ts";

describe("a Site's name", () => {
  it("is one trimmed line", () => {
    expect(readPhiSiteName("  ACME Shop & Co. ")).toBe("ACME Shop & Co.");
    for (const name of ["a\nb", "a\r\n[Service]", "a\tb", "a\u001b[2J", "a\u0085b", "a\u2028b", "a\u202eb"]) {
      expect(() => readPhiSiteName(name)).toThrow(/no line breaks or other control characters/u);
    }
    expect(() => readPhiSiteName("  ")).toThrow(/needs a name/u);
  });

  it("is refused by the writers of a new and of a changed Site before any statement", async () => {
    const statements: string[] = [];
    const db = { query: async (sql: string) => { statements.push(sql); return { rows: [] }; } };
    const site = {
      key: "acme", name: "A\nB", hostname: "a.test", publicBaseUrl: "https://a.test", defaultLocale: "en",
      availableLocales: ["en"], supportEmail: "a@a.test", mailHost: "a.test",
    };
    await expect(insertPhiSite(db as never, site)).rejects.toThrow(/control characters/u);
    await expect(updatePhiCliSite(db as never, {
      siteKey: "acme", name: "A\nB", mailFrom: "no-reply@a.test", mailFromName: "A\nB", contactRecipient: "a@a.test",
    })).rejects.toThrow(/control characters/u);
    expect(statements).toEqual([]);
  });
});
