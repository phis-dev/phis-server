import type { Pool, PoolClient } from "pg";

import { PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY } from "@phis/contracts/billing";

import { lockPhisBillingSeriesKey, readOpenPhisBillingSeriesByKey, takePhisBillingSerial } from "../db/billing.mts";
import {
  insertPhisCustomerNumber, isPhisCustomerNumberHeld, listPhisMembersWithoutCustomerNumber, readPhisCustomerNumber, readPhisCustomerNumberTimeZone,
} from "../db/customer-numbers.mts";
import { withPoolTransaction } from "./db-transaction.ts";
import { parsePhisBillingTemplate, phisBillingCalendarOf, phisBillingCounterYear, renderPhisBillingNumber } from "./billing/number-template.ts";

type Db = Pick<PoolClient, "query">;

/**
 * A person's customer number on a Site (`PhisBillingDocument.customerNumber`, the `users:v1` field
 * `customerNumber`; PAYMENTS.md, customer numbers): given once from the Site's open customer number series
 * (`PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY`, a number series like the invoices' -- the same template,
 * counter and versioning), stored in `site_customer_numbers`, and never changed. Not `server-only`: the
 * membership the CLI creates and `phis site customer-numbers assign` give numbers the same way.
 */

/**
 * The person's customer number, given now where they have none: from the Site's open customer number
 * series, its year and month those of `at` in the Site's time zone. `null` where the Site has no open
 * customer number series -- nothing is given then. Runs in the caller's transaction, which it must be
 * in: the series' key lock (the one replacing the series takes too) serializes every number of the Site
 * until it commits, and its counter row rolls back with it, so two people never get one number and a
 * rolled-back membership leaves no gap. A number another person already holds -- an earlier template that
 * rendered the same text -- is passed over.
 */
export async function assignPhisCustomerNumber(db: Db, siteId: number, userId: number, at: Date = new Date()): Promise<string | null> {
  const held = await readPhisCustomerNumber(db, siteId, userId);
  if (held !== null) return held;
  await lockPhisBillingSeriesKey(db, siteId, PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY);
  // Read again under the lock: another transaction may have given this person one while this one waited.
  const given = await readPhisCustomerNumber(db, siteId, userId);
  if (given !== null) return given;
  const series = await readOpenPhisBillingSeriesByKey(db, siteId, PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY, true);
  if (!series) return null;
  const parts = parsePhisBillingTemplate(series.template, series.reset);
  const calendar = phisBillingCalendarOf(at, await readPhisCustomerNumberTimeZone(db, siteId));
  const period = phisBillingCounterYear(series.reset, calendar);
  for (;;) {
    const number = renderPhisBillingNumber(parts, await takePhisBillingSerial(db, series.id, period), calendar);
    if (await isPhisCustomerNumberHeld(db, siteId, number)) continue;
    await insertPhisCustomerNumber(db, { siteId, userId, number, seriesId: series.id });
    return number;
  }
}

/** Thrown inside the transaction of a dry run, so that everything it gave is rolled back. */
class PhisCustomerNumberDryRun extends Error {
  readonly result: PhisCustomerNumberAssignment;
  constructor(result: PhisCustomerNumberAssignment) {
    super("dry run");
    this.result = result;
  }
}

export type PhisCustomerNumberAssignment = {
  /** The open customer number series the numbers come from; `null` where the Site has none, and nothing was given. */
  series: { id: string; template: string } | null;
  /** In the order they joined; with `dryRun`, what would be given now and was not kept. */
  assigned: { userId: number; number: string; joinedAt: string }[];
  /** Members still without a number: all of them without a series, none otherwise. */
  pending: number;
  dryRun: boolean;
};

/**
 * Gives every member of the Site without a customer number one, in the order they joined (the
 * membership's creation, then its id) -- what `phis site customer-numbers assign` runs once for the
 * members who joined before the Site had a customer number series. One transaction: all of them or none.
 * `dryRun` gives them in that transaction and rolls it back, so it answers the very numbers a real run
 * would give now, and keeps none.
 */
export async function assignPhisCustomerNumbersToMembers(pool: Pick<Pool, "connect">, siteId: number,
  options: { dryRun: boolean }): Promise<PhisCustomerNumberAssignment> {
  try {
    return await withPoolTransaction(pool, async db => {
      // Listed under the lock, so nobody is given a number by a membership between the list and this run.
      await lockPhisBillingSeriesKey(db, siteId, PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY);
      const members = await listPhisMembersWithoutCustomerNumber(db, siteId);
      const series = await readOpenPhisBillingSeriesByKey(db, siteId, PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY);
      if (!series) return { series: null, assigned: [], pending: members.length, dryRun: options.dryRun };
      const assigned: PhisCustomerNumberAssignment["assigned"] = [];
      const at = new Date();
      for (const member of members) {
        const number = await assignPhisCustomerNumber(db, siteId, member.userId, at);
        if (number !== null) assigned.push({ userId: member.userId, number, joinedAt: member.joinedAt });
      }
      const result = { series: { id: series.id, template: series.template }, assigned, pending: members.length - assigned.length, dryRun: options.dryRun };
      if (options.dryRun) throw new PhisCustomerNumberDryRun(result);
      return result;
    });
  } catch (error) {
    if (error instanceof PhisCustomerNumberDryRun) return error.result;
    throw error;
  }
}
