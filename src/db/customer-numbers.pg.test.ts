import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY } from "@phis/contracts/billing";

vi.mock("@/lib/addons/event-trigger.ts", () => ({ schedulePhisAddonEventDelivery: vi.fn() }));

import { closePhiTestPool, createPhiTestSite, createPhiTestUser, dropPhiTestSites, requirePhiTestDatabase, type PhiTestSite } from "../../test/pg/harness";
import { createPhisBillingSeriesOf, listPhisBillingSeriesOf } from "@/lib/billing/series";
import { assignPhisCustomerNumber, assignPhisCustomerNumbersToMembers } from "@/lib/customer-number";
import { withPoolTransaction } from "@/lib/db-transaction";
import { insertPhiSite } from "./cli-sites.mts";
import { readPhisCustomerNumber } from "./customer-numbers.mts";
import { ensurePhiDefaultSiteMembership } from "./user-site-membership-default.mts";
import { recordUserSiteLogin, upsertUserSiteMembership } from "./user-site-memberships";

/**
 * A person's customer number (PAYMENTS.md, customer numbers): given once from the Site's open `customer`
 * series when a membership is created -- by every road that creates one -- and by the operator's assign
 * for those who joined before; gap-free and unique under concurrency, kept across a new template, its year
 * that of the Site's time zone.
 */
describe("customer numbers", () => {
  const series = async (site: PhiTestSite, template: string, reset: "none" | "yearly" = "none", replaces?: string) =>
    createPhisBillingSeriesOf(await requirePhiTestDatabase(), site.id, "UTC",
      { key: PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY, label: "Customer numbers", template, reset, ...(replaces ? { replaces } : {}) }, []);
  const assign = async (site: PhiTestSite, userId: number, at?: Date) => {
    const pool = await requirePhiTestDatabase();
    return withPoolTransaction(pool, (db) => assignPhisCustomerNumber(db, site.id, userId, at));
  };
  const numberOf = async (site: PhiTestSite, userId: number) => readPhisCustomerNumber(await requirePhiTestDatabase(), site.id, userId);
  /** An account that is a member of no Site yet; removed after the suite. */
  const accounts: number[] = [];
  const account = async () => {
    const pool = await requirePhiTestDatabase();
    const { rows } = await pool.query<{ id: number }>("INSERT INTO phis.user_accounts DEFAULT VALUES RETURNING id");
    accounts.push(rows[0]!.id);
    return rows[0]!.id;
  };

  beforeAll(async () => {
    await requirePhiTestDatabase();
  });

  afterAll(async () => {
    const pool = await requirePhiTestDatabase();
    await dropPhiTestSites();
    await pool.query("DELETE FROM phis.user_accounts WHERE id = ANY($1::int[])", [accounts]);
    await closePhiTestPool();
  });

  it("gives nobody a number without an open series, and every road that creates a membership one from it", async () => {
    const site = await createPhiTestSite("cn-roads");
    const pool = await requirePhiTestDatabase();
    const before = await account();
    expect(await withPoolTransaction(pool, (db) => ensurePhiDefaultSiteMembership(db, before, site.id))).toBe(true);
    expect(await numberOf(site, before)).toBeNull();

    await series(site, "PGC-{xxx}");
    const registered = await account();
    expect(await withPoolTransaction(pool, (db) => ensurePhiDefaultSiteMembership(db, registered, site.id))).toBe(true);
    expect(await numberOf(site, registered)).toBe("PGC-001");
    // An existing membership is left as it is, and so is its number.
    expect(await withPoolTransaction(pool, (db) => ensurePhiDefaultSiteMembership(db, registered, site.id))).toBe(false);
    expect(await numberOf(site, registered)).toBe("PGC-001");

    const added = await account();
    await upsertUserSiteMembership({ userId: added, siteId: site.id });
    expect(await numberOf(site, added)).toBe("PGC-002");
    const signedIn = await account();
    await recordUserSiteLogin(signedIn, site.id);
    expect(await numberOf(site, signedIn)).toBe("PGC-003");
    // A save of an existing membership and a later sign-in give nothing new.
    await upsertUserSiteMembership({ userId: added, siteId: site.id });
    await recordUserSiteLogin(signedIn, site.id);
    expect([await numberOf(site, added), await numberOf(site, signedIn)]).toEqual(["PGC-002", "PGC-003"]);
    // The one who joined before the series still has none until the operator assigns.
    expect(await numberOf(site, before)).toBeNull();
  });

  it("gives a number once: a second call answers the same, and the counter does not move", async () => {
    const site = await createPhiTestSite("cn-once");
    const created = await series(site, "ONC-{xxx}");
    const person = await createPhiTestUser(site);
    expect(await assign(site, person)).toBe("ONC-001");
    expect(await assign(site, person)).toBe("ONC-001");
    const [listed] = await listPhisBillingSeriesOf(await requirePhiTestDatabase(), site.id, "UTC");
    expect(listed).toMatchObject({ id: created.id, next: "ONC-002" });
  });

  it("gives concurrent people distinct numbers without a gap, and one person asked for twice at once one number", async () => {
    const site = await createPhiTestSite("cn-parallel");
    await series(site, "PAR-{xxx}");
    const people: number[] = [];
    for (let index = 0; index < 6; index += 1) people.push(await createPhiTestUser(site));
    const numbers = await Promise.all(people.map((person) => assign(site, person)));
    expect([...numbers].sort()).toEqual(["PAR-001", "PAR-002", "PAR-003", "PAR-004", "PAR-005", "PAR-006"]);
    const twice = await createPhiTestUser(site);
    const [first, second] = await Promise.all([assign(site, twice), assign(site, twice)]);
    expect(first).toBe("PAR-007");
    expect(second).toBe("PAR-007");
    expect((await listPhisBillingSeriesOf(await requirePhiTestDatabase(), site.id, "UTC"))[0]!.next).toBe("PAR-008");
  });

  it("keeps the numbers given when the template changes, numbers the next by the new one, and passes over one already held", async () => {
    const site = await createPhiTestSite("cn-template");
    const old = await series(site, "TPL-{xxx}");
    const early = await createPhiTestUser(site);
    expect(await assign(site, early)).toBe("TPL-001");
    // The same text again: its first number is held, so it is passed over.
    const again = await series(site, "TPL-{xxx}", "none", old.id);
    const next = await createPhiTestUser(site);
    expect(await assign(site, next)).toBe("TPL-002");
    await series(site, "NEW-{xxxx}", "none", again.id);
    const late = await createPhiTestUser(site);
    expect(await assign(site, late)).toBe("NEW-0001");
    expect([await numberOf(site, early), await numberOf(site, next)]).toEqual(["TPL-001", "TPL-002"]);
    expect(await assign(site, early)).toBe("TPL-001");
  });

  it("reads the year in the Site's time zone and counts per year with a yearly reset", async () => {
    const site = await createPhiTestSite("cn-zone");
    const pool = await requirePhiTestDatabase();
    await series(site, "YR-{YY}{xxx}", "yearly");
    // 31 December 2026, 11:00 UTC is already 1 January 2027 at UTC+14.
    await pool.query("UPDATE phis.sites SET time_zone = 'Pacific/Kiritimati' WHERE id = $1", [site.id]);
    expect(await assign(site, await createPhiTestUser(site), new Date("2026-12-31T11:00:00Z"))).toBe("YR-27001");
    // 1 January 2027, 05:00 UTC is still 31 December 2026 at UTC-11.
    await pool.query("UPDATE phis.sites SET time_zone = 'Pacific/Pago_Pago' WHERE id = $1", [site.id]);
    expect(await assign(site, await createPhiTestUser(site), new Date("2027-01-01T05:00:00Z"))).toBe("YR-26001");
    expect(await assign(site, await createPhiTestUser(site), new Date("2027-01-01T05:00:00Z"))).toBe("YR-26002");
  });

  it("assigns the members without one in the order they joined; a dry run answers the same numbers and keeps none", async () => {
    const site = await createPhiTestSite("cn-assign");
    const pool = await requirePhiTestDatabase();
    const people = [await createPhiTestUser(site), await createPhiTestUser(site), await createPhiTestUser(site)];
    // Joined in the order third, first, second.
    for (const [index, person] of [people[2]!, people[0]!, people[1]!].entries()) {
      await pool.query("UPDATE phis.user_site_memberships SET created_at = $3 WHERE site_id = $1 AND user_id = $2",
        [site.id, person, new Date(Date.UTC(2026, 0, 1 + index))]);
    }
    expect(await assignPhisCustomerNumbersToMembers(pool, site.id, { dryRun: false })).toEqual({ series: null, assigned: [], pending: 3, dryRun: false });

    const created = await series(site, "ASG-{xxx}");
    const dry = await assignPhisCustomerNumbersToMembers(pool, site.id, { dryRun: true });
    expect(dry).toMatchObject({ series: { id: created.id, template: "ASG-{xxx}" }, pending: 0, dryRun: true });
    expect(dry.assigned.map((entry) => [entry.userId, entry.number])).toEqual([[people[2], "ASG-001"], [people[0], "ASG-002"], [people[1], "ASG-003"]]);
    expect(await numberOf(site, people[2]!)).toBeNull();
    expect((await listPhisBillingSeriesOf(pool, site.id, "UTC"))[0]!.next).toBe("ASG-001");

    const done = await assignPhisCustomerNumbersToMembers(pool, site.id, { dryRun: false });
    expect(done.assigned).toEqual(dry.assigned.map((entry) => ({ ...entry })));
    expect(await numberOf(site, people[1]!)).toBe("ASG-003");
    // A second run finds nobody left.
    expect((await assignPhisCustomerNumbersToMembers(pool, site.id, { dryRun: false })).assigned).toEqual([]);
  });

  it("starts a new Site with a customer number series from its key", async () => {
    const pool = await requirePhiTestDatabase();
    const key = `pgtest-cn-new-${process.pid}`;
    const created = await withPoolTransaction(pool, (db) => insertPhiSite(db, {
      key, name: key, hostname: `${key}.invalid`, publicBaseUrl: `https://${key}.invalid`, defaultLocale: "en", availableLocales: ["en"],
      supportEmail: `${key}@example.invalid`, mailHost: `${key}.invalid`,
    }));
    const [customers] = await listPhisBillingSeriesOf(pool, created.id, "UTC");
    expect(customers).toMatchObject({ key: "customer", label: "Customer numbers", template: "PGT-{YY}{xxxxx}", reset: "yearly", kinds: [], sources: [] });
  });
});
