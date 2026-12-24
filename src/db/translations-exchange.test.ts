import { describe, expect, it } from "vitest";

import { importPhiTranslations, readPhiTranslationDefect, readPhiTranslationExchangeFile } from "./translations-exchange.mts";

describe("a translation standing in for its source", () => {
  it("keeps every placeholder, as often as the source has it", () => {
    expect(readPhiTranslationDefect("Delete %n files", "Web UI label", "Supprimer %n fichiers")).toBeNull();
    expect(readPhiTranslationDefect("Hello {name}", "", "Bonjour {name}")).toBeNull();
    expect(readPhiTranslationDefect("Delete %n files", "", "Supprimer les fichiers")).toMatch(/placeholders/);
    expect(readPhiTranslationDefect("%1 of %2", "", "%1 de %1")).toMatch(/placeholders/);
  });

  it("keeps the tags of an html unit, and only there", () => {
    expect(readPhiTranslationDefect("Read <strong>this</strong>", "[html]Web UI message", "Lisez <strong>ceci</strong>"))
      .toBeNull();
    expect(readPhiTranslationDefect("Read <strong>this</strong>", "[html]Web UI message", "Lisez ceci")).toMatch(/tags/);
    expect(readPhiTranslationDefect("Read <strong>this</strong>", "Web UI message", "Lisez ceci")).toBeNull();
  });

  it("is never empty", () => {
    expect(readPhiTranslationDefect("Save", "", "  ")).toMatch(/empty/);
  });
});

describe("an exchange file", () => {
  it("is read only when it is one", () => {
    const file = { version: 1, store: "global", locale: "fr", exportedAt: "x", entries: [{ hash: "a", ctx: "", msg: "Save", translation: null }] };
    expect(readPhiTranslationExchangeFile(JSON.stringify(file)).entries).toHaveLength(1);
    expect(() => readPhiTranslationExchangeFile("{")).toThrow(/not JSON/);
    expect(() => readPhiTranslationExchangeFile(JSON.stringify({ ...file, version: 2 }))).toThrow(/version 1/);
    expect(() => readPhiTranslationExchangeFile(JSON.stringify({ ...file, entries: [{ hash: "a", ctx: "", msg: 1 }] })))
      .toThrow(/Entry 1/);
  });
});

describe("a context in a file", () => {
  it("whose flag envelope is broken carries no flag, so the check does not throw", () => {
    expect(readPhiTranslationDefect("Read <b>x</b>", "[bogus]ctx", "Lisez x")).toBeNull();
  });
});

describe("an import into a Site's store", () => {
  it("is refused, before anything is written, for a locale the Site does not offer", async () => {
    const statements: string[] = [];
    const client = {
      query: async (sql: string) => {
        statements.push(sql);
        if (sql.includes("FROM phis.sites WHERE key")) return { rows: [{ id: 3 }] };
        if (sql.includes("default_locale")) return { rows: [{ default_locale: "de", available_locales: ["de", "en", "fr", "es"] }] };
        return { rows: [] };
      },
      release: () => undefined,
    };
    const file = { version: 1 as const, store: "demo", locale: "de-CH", exportedAt: "x", entries: [] };
    await expect(importPhiTranslations({ connect: async () => client } as never, file, { siteKey: "demo" }))
      .rejects.toThrow(/de-CH is not one of the Site "demo"'s locales \(de, en, fr, es\)/);
    expect(statements.some((sql) => /INSERT|UPDATE|DELETE/.test(sql))).toBe(false);
  });
});
