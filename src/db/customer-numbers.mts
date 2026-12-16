import type { PoolClient } from "pg";

type Db = Pick<PoolClient, "query">;

/**
 * A person's customer number on a Site (`phis.site_customer_numbers`; DB.md, customer numbers): every
 * statement of it. What it means and when it is given is `src/lib/customer-number.ts`. Not `server-only`:
 * the operator's CLI gives numbers too.
 */

/** The person's customer number on the Site; `null` where they were given none. */
export async function readPhisCustomerNumber(db: Db, siteId: number, userId: number): Promise<string | null> {
  const { rows } = await db.query<{ number: string }>("SELECT number FROM phis.site_customer_numbers WHERE site_id = $1 AND user_id = $2",
    [siteId, userId]);
  return rows[0]?.number ?? null;
}

/** Whether a person of the Site holds this number already, as written. */
export async function isPhisCustomerNumberHeld(db: Db, siteId: number, number: string): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM phis.site_customer_numbers WHERE site_id = $1 AND number = $2", [siteId, number]);
  return rows.length > 0;
}

/** Stores a number given now; the caller holds the series' lock and has seen the person without one. */
export async function insertPhisCustomerNumber(db: Db, input: { siteId: number; userId: number; number: string; seriesId: string }) {
  await db.query("INSERT INTO phis.site_customer_numbers (site_id, user_id, number, series_id) VALUES ($1, $2, $3, $4::uuid)",
    [input.siteId, input.userId, input.number, input.seriesId]);
}

/** The Site's time zone, the one a number's year and month are read in. */
export async function readPhisCustomerNumberTimeZone(db: Db, siteId: number): Promise<string> {
  const { rows } = await db.query<{ time_zone: string }>("SELECT time_zone FROM phis.sites WHERE id = $1", [siteId]);
  if (!rows[0]) throw new Error(`Site ${siteId} does not exist.`);
  return rows[0].time_zone;
}

/** The Site's members without a customer number, in the order they joined (the membership's creation, then its id). */
export async function listPhisMembersWithoutCustomerNumber(db: Db, siteId: number): Promise<{ userId: number; joinedAt: string }[]> {
  const { rows } = await db.query<{ user_id: number; created_at: Date }>(`SELECT m.user_id, m.created_at
    FROM phis.user_site_memberships m
    WHERE m.site_id = $1 AND NOT EXISTS (SELECT 1 FROM phis.site_customer_numbers cn WHERE cn.site_id = m.site_id AND cn.user_id = m.user_id)
    ORDER BY m.created_at, m.id`, [siteId]);
  return rows.map(row => ({ userId: row.user_id, joinedAt: row.created_at.toISOString() }));
}

/**
 * The people of the Site whose customer number a typed search names: compared in upper case and without
 * hyphens or spaces on either side (`PHI-2600001`, `phi2600001`), over `site_customer_numbers_search_idx`
 * -- an equality, never a pattern. Usually one; two only where two templates wrote the same characters
 * apart from a hyphen. `[]` for anything else.
 */
export async function findPhisCustomerNumberHolders(db: Db, siteId: number, typed: string): Promise<number[]> {
  const key = typed.trim().toUpperCase().replace(/[-\s]/gu, "");
  if (!key) return [];
  const { rows } = await db.query<{ user_id: number }>(`SELECT cn.user_id FROM phis.site_customer_numbers cn
    WHERE cn.site_id = $1 AND upper(replace(cn.number, '-', '')) = $2 ORDER BY cn.user_id`, [siteId, key]);
  return rows.map(row => row.user_id);
}
