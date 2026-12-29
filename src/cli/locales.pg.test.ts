import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getPool } from "@/lib/db";

import { closePhiTestPool, createPhiTestSite, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";
import { runPhisLocaleCommand } from "./locales.mts";

/** The configuration is a folder of the test's own; the Sites are the development database's, one of them ours. */
describe("phis locale, against PostgreSQL", () => {
  let site: PhiTestSite;
  let root: string;
  const runtimePath = () => path.join(root, "config", "phis-runtime.json");
  const run = (command: "list" | "add" | "del", locale = "") => runPhisLocaleCommand({ pool: getPool, configRoot: root }, command, locale);
  const written = () => JSON.parse(readFileSync(runtimePath(), "utf8"));

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("cli-locales");
    await getPool().query("UPDATE phis.sites SET available_locales = ARRAY['en','lv','zh-Hant'] WHERE id = $1", [site.id]);
    root = mkdtempSync(path.join(tmpdir(), "phis-cli-locales-"));
    mkdirSync(path.join(root, "config"));
  });

  beforeEach(() => {
    writeFileSync(path.join(root, "config", "phis-config.json"), "{}");
    writeFileSync(runtimePath(), JSON.stringify({
      api: { publicToken: "kept" },
      translation: { mode: "none", supportedLocales: ["en", "lv", "zh", "sk", "et"] },
      sites: { overrides: { other: { sourceLocale: "et" } } },
    }));
  });

  afterAll(async () => {
    rmSync(root, { recursive: true, force: true });
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("lists each language with the Sites offering it, a script counted as its language", async () => {
    const { answer } = await run("list");
    const locales = answer.locales as { locale: string; sites: string[] }[];
    expect(locales.map((entry) => entry.locale)).toEqual(["en", "lv", "zh", "sk", "et"]);
    expect(locales.filter((entry) => entry.sites.includes(site.key)).map((entry) => entry.locale)).toEqual(["en", "lv", "zh"]);
  });

  it("adds a language and touches nothing else in the file", async () => {
    await run("add", "JA");
    expect(written()).toMatchObject({
      api: { publicToken: "kept" },
      translation: { mode: "none", supportedLocales: ["en", "lv", "zh", "sk", "et", "ja"] },
    });
    await expect(run("add", "ja")).rejects.toThrow(/already/u);
    await expect(run("add", "pt-BR")).rejects.toThrow(/Name pt: a Site may then offer pt-BR/u);
    await expect(run("add", "xx")).rejects.toThrow(/not a locale/u);
  });

  it("takes out a language no Site uses, and refuses one that is offered or written in", async () => {
    await expect(run("del", "lv")).rejects.toThrow(new RegExp(`lv by .*${site.key}`, "u"));
    await expect(run("del", "zh")).rejects.toThrow(/zh-Hant by /u);
    await expect(run("del", "et")).rejects.toThrow(/source language of other/u);
    await expect(run("del", "en")).rejects.toThrow(/stays/u);
    await expect(run("del", "ja")).rejects.toThrow(/not among/u);
    await run("del", "sk");
    expect(written().translation.supportedLocales).toEqual(["en", "lv", "zh", "et"]);
  });
});
