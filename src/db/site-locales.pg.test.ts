import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { getPool } from "@/lib/db";
import { writePhiSiteLocalesWithDb } from "./cli-sites.mts";

describe("a Site's locales against PostgreSQL", () => {
  let site: PhiTestSite;
  const supportedLocales = ["en", "de", "fr"];

  beforeAll(async () => {
    await requirePhiTestDatabase();
    await dropPhiTestSites();
    site = await createPhiTestSite("locales");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  it("puts the default first among the available locales, refuses an unsupported one, and deletes no translation", async () => {
    const pool = getPool();
    const set = await writePhiSiteLocalesWithDb(pool, { siteId: site.id, defaultLocale: "DE", availableLocales: ["en"], supportedLocales });
    expect(set).toMatchObject({ defaultLocale: "de", availableLocales: ["de", "en"] });
    await expect(writePhiSiteLocalesWithDb(pool, { siteId: site.id, defaultLocale: "xx", availableLocales: [], supportedLocales }))
      .rejects.toThrow(/supportedLocales/);
    await expect(writePhiSiteLocalesWithDb(pool, { siteId: site.id, defaultLocale: "de", availableLocales: ["xx"], supportedLocales }))
      .rejects.toThrow(/"xx"/);

    const { rows: [msg] } = await pool.query<{ id: number }>(
      "INSERT INTO phis.tr_site_msg (site_id, msg, msg_hash, ctx) VALUES ($1, 'Hello', sha256('Hello'::bytea), '') RETURNING id",
      [site.id],
    );
    await pool.query("INSERT INTO phis.tr_site_lang (msg_id, locale, translation) VALUES ($1, 'en', 'Hello')", [msg!.id]);
    const narrowed = await writePhiSiteLocalesWithDb(pool, { siteId: site.id, defaultLocale: "de", availableLocales: ["de"], supportedLocales });
    expect(narrowed.availableLocales).toEqual(["de"]);
    const { rows } = await pool.query("SELECT 1 FROM phis.tr_site_lang WHERE msg_id = $1 AND locale = 'en'", [msg!.id]);
    expect(rows).toHaveLength(1);
  });

  it("keeps a region through every later save, and a language the installation no longer lists", async () => {
    const pool = getPool();
    const read = async () => (await pool.query<{ available_locales: string[] }>(
      "SELECT available_locales FROM phis.sites WHERE id = $1", [site.id],
    )).rows[0]!.available_locales;
    await writePhiSiteLocalesWithDb(pool, { siteId: site.id, defaultLocale: "de", availableLocales: ["de-CH", "fr"], supportedLocales });
    expect(await read()).toEqual(["de", "de-CH", "fr"]);
    await writePhiSiteLocalesWithDb(pool, { siteId: site.id, defaultLocale: "de", availableLocales: await read(), supportedLocales: ["en", "de"] });
    expect(await read()).toEqual(["de", "de-CH", "fr"]);
  });
});
