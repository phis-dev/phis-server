import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  closePhiTestPool,
  createPhiTestSite,
  createPhiTestUser,
  dropPhiTestSites,
  requirePhiTestDatabase,
  type PhiTestSite,
} from "../../test/pg/harness";
import { listAdminUsersForSite, phisPhoneQueryDigits, searchSiteMembers } from "./user-admin";
import { readPhisCustomerNumber } from "./customer-numbers.mts";
import { createPhisBillingSeriesOf } from "@/lib/billing/series";
import { assignPhisCustomerNumbersToMembers } from "@/lib/customer-number";

/**
 * The Site's members for a picker that names a person by user id (`GET /api/site/members`): found by name,
 * address or telephone number, a page at a time, answered by id and name -- never by what was searched for.
 */
describe("searching the Site's members", () => {
  let site: PhiTestSite;
  let other: PhiTestSite;
  let ada: number;
  let alan: number;
  let nameless: number;
  let stranger: number;

  async function profile(userId: number, first: string, last: string, displayName: string | null = null) {
    const pool = await requirePhiTestDatabase();
    await pool.query(
      `INSERT INTO phis.user_profiles (user_id, first_name, last_name, display_name) VALUES ($1, $2, $3, $4)`,
      [userId, first, last, displayName],
    );
  }

  async function addressOf(userId: number) {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ email_normalized: string }>(
      `SELECT email_normalized FROM phis.user_emails WHERE user_id = $1`,
      [userId],
    );
    return rows[0]!.email_normalized;
  }

  beforeAll(async () => {
    await requirePhiTestDatabase();
    site = await createPhiTestSite("site-members");
    other = await createPhiTestSite("site-members-other");
    ada = await createPhiTestUser(site);
    await profile(ada, "Ada", "Lovelace");
    alan = await createPhiTestUser(site);
    await profile(alan, "Alan", "Turing", "Prof. 100% Turing");
    nameless = await createPhiTestUser(site);
    stranger = await createPhiTestUser(other);
    await profile(stranger, "Ada", "Elsewhere");
  });

  afterAll(async () => {
    await dropPhiTestSites();
    await closePhiTestPool();
  });

  const search = (query: string, page = 1, pageSize = 20) =>
    searchSiteMembers({ siteId: site.id, query, page, pageSize });

  /** Both Sites number their members from the same template, so a number of the other Site is one of this Site's too. */
  async function numberEveryone() {
    const pool = await requirePhiTestDatabase();
    for (const target of [site, other]) {
      await createPhisBillingSeriesOf(pool, target.id, "UTC", { key: "customer", label: "Customer numbers", template: "PGM-{xxxxx}", reset: "none" }, []);
      await assignPhisCustomerNumbersToMembers(pool, target.id, { dryRun: false });
    }
  }
  const numberOf = async (target: PhiTestSite, userId: number) => (await readPhisCustomerNumber(await requirePhiTestDatabase(), target.id, userId))!;

  it("answers every member of this Site, ordered by name, and nobody of another", async () => {
    expect(await search("")).toEqual([
      // No name sorts first, shown by id: an address never stands in for a name.
      { userId: nameless, displayName: `#${nameless}` },
      { userId: ada, displayName: "Ada Lovelace" },
      { userId: alan, displayName: "Prof. 100% Turing" },
    ]);
  });

  it("finds a member by a part of the name, and by an address without showing it", async () => {
    expect(await search("lovel")).toEqual([{ userId: ada, displayName: "Ada Lovelace" }]);
    expect(await search("ADA")).toEqual([{ userId: ada, displayName: "Ada Lovelace" }]);
    expect(await search(await addressOf(nameless))).toEqual([{ userId: nameless, displayName: `#${nameless}` }]);
  });

  it("takes % and _ as the characters they are", async () => {
    expect(await search("100%")).toEqual([{ userId: alan, displayName: "Prof. 100% Turing" }]);
    expect(await search("_")).toEqual([]);
  });

  it("finds a member by the digits of a telephone number however it is written, and only by a number", async () => {
    const pool = await requirePhiTestDatabase();
    await pool.query(`UPDATE phis.user_profiles SET phone = '+41 (0)44 123 45 67' WHERE user_id = $1`, [ada]);
    await pool.query(`UPDATE phis.user_profiles SET mobile = '079/555.01.02' WHERE user_id = $1`, [alan]);
    await pool.query(`UPDATE phis.user_profiles SET phone = '079 555 01 02' WHERE user_id = $1`, [stranger]);
    expect(await search("044 123 45")).toEqual([{ userId: ada, displayName: "Ada Lovelace" }]);
    expect(await search("+41 79 555 01 02")).toEqual([]);
    expect(await search("079 555-01-02")).toEqual([{ userId: alan, displayName: "Prof. 100% Turing" }]);
    expect(await search("0041795550102")).toEqual([]);
    expect(await search("5550102")).toEqual([{ userId: alan, displayName: "Prof. 100% Turing" }]);
    // Digits beside letters are a name, and fewer than three digits are no number.
    expect(await search("Ada 044")).toEqual([]);
    expect(phisPhoneQueryDigits("Ada 044")).toBeNull();
    expect(phisPhoneQueryDigits("44")).toBeNull();
    expect(phisPhoneQueryDigits("007")).toBeNull();
    expect(phisPhoneQueryDigits("+41 (0)44")).toBe("41044");
  });

  it("finds by a customer number nobody, while nobody was given one", async () => {
    expect(await search("PGM-00001")).toEqual([]);
  });

  it("finds exactly the member a stored customer number of this Site names, in any case and without the hyphen, over its index", async () => {
    await numberEveryone();
    const number = await numberOf(site, ada);
    expect(number).toMatch(/^PGM-[0-9]{5}$/u);
    expect(await search(number)).toEqual([{ userId: ada, displayName: "Ada Lovelace" }]);
    expect(await search(` ${number.toLowerCase().replace("-", "")} `)).toEqual([{ userId: ada, displayName: "Ada Lovelace" }]);
    // A number only part of it, or of another template, names nobody: an equality, not a pattern.
    expect(await search(number.slice(0, -1))).toEqual([]);
    expect(await search(number.replace("PGM", "XYZ"))).toEqual([]);
    // The stranger's number on the other Site is a number this Site gave somebody else, or nobody.
    const theirs = await numberOf(other, stranger);
    expect((await search(theirs)).map((row) => row.userId)).not.toContain(stranger);
    // The search compares over `site_customer_numbers_search_idx`, never a scan with a pattern.
    const client = await (await requirePhiTestDatabase()).connect();
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL enable_seqscan = off");
      const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN SELECT cn.user_id FROM phis.site_customer_numbers cn
        WHERE cn.site_id = $1 AND upper(replace(cn.number, '-', '')) = $2`, [site.id, "PGM00001"]);
      expect(rows.map((row) => row["QUERY PLAN"]).join("\n")).toMatch(/site_customer_numbers_search_idx/u);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("finds the account a customer number names in the Site's user list too, and lists every row with its number", async () => {
    const list = async (search: string) =>
      (await listAdminUsersForSite(site.id, { ladders: new Map(), search })).rows;
    const number = await numberOf(site, alan);
    expect((await list(number.toLowerCase())).map((row) => row.id)).toEqual([alan]);
    expect((await list(number.replace("-", ""))).map((row) => [row.id, row.customerNumber])).toEqual([[alan, number]]);
    expect(await list(number.replace("PGM", "ABC"))).toEqual([]);
    expect((await list("")).map((row) => row.customerNumber)).toEqual(
      await Promise.all((await list("")).map((row) => numberOf(site, row.id))),
    );
  });

  it("answers one page at a time", async () => {
    expect((await search("", 1, 2)).map((row) => row.userId)).toEqual([nameless, ada]);
    expect((await search("", 2, 2)).map((row) => row.userId)).toEqual([alan]);
    expect(await search("", 3, 2)).toEqual([]);
  });
});
