import { randomBytes, randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY } from "@phis/contracts/billing";

import { withPoolTransaction } from "../lib/db-transaction.ts";
import { readPhiSiteName } from "../lib/helpers/site-name.ts";
import { selectPhiSiteLocales } from "../lib/locale.ts";
import { insertPhisBillingSeries } from "./billing.mts";
import { setSiteMediaLimitWithDb } from "./media-space-quota.mts";
import { SITE_FLAG_ACTIVE } from "../lib/site-flags.ts";

export type PhiCliSiteRecord = {
  id: number;
  key: string;
  name: string;
  hostname: string;
  enabled: boolean;
  publicBaseUrl: string;
  supportEmail: string;
  defaultLocale: string;
  availableLocales: string[];
  timeZone: string;
  /** How many days the users:v1 access log is kept (`sites.users_access_log_days`). */
  usersAccessLogDays: number;
  mailFrom?: string;
  contactRecipient?: string;
};

type SiteRow = {
  id: number;
  key: string;
  name: string;
  hostname: string;
  flags: number;
  public_base_url: string;
  support_email: string;
  default_locale: string;
  available_locales: string[] | null;
  time_zone: string;
  users_access_log_days: number;
  mail_from: string | null;
  contact_recipient: string | null;
};

function mapSiteRow(row: SiteRow): PhiCliSiteRecord {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    hostname: row.hostname,
    enabled: (row.flags & SITE_FLAG_ACTIVE) !== 0,
    publicBaseUrl: row.public_base_url,
    supportEmail: row.support_email,
    defaultLocale: row.default_locale,
    availableLocales: row.available_locales ?? [row.default_locale],
    timeZone: row.time_zone,
    usersAccessLogDays: row.users_access_log_days,
    mailFrom: row.mail_from ?? undefined,
    contactRecipient: row.contact_recipient ?? undefined,
  };
}

/**
 * The customer number series a new Site starts with (`PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY`): the first
 * three letters and digits of its key in capitals, the year of the number and a five-digit serial counted
 * per year (`SKE-2600001`). Admin or Accountant replace it in the Accounting Area before anybody joins
 * where the Site wants another; numbers given stay as they were.
 */
export function phiSiteCustomerNumberTemplate(siteKey: string) {
  const prefix = siteKey.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 3) || "PHS";
  return `${prefix}-{YY}{xxxxx}`;
}

export type PhiSiteInsertInput = {
  key: string;
  name: string;
  hostname: string;
  publicBaseUrl: string;
  defaultLocale: string;
  availableLocales: string[];
  supportEmail: string;
  mailHost: string;
  /** An IANA zone, already validated (`normalizePhiTimeZone`); UTC where the caller names none. */
  timeZone?: string;
};

/**
 * Writes a new Site, the Auth configuration row every Site has and its customer number series
 * (`phiSiteCustomerNumberTemplate`), on whatever connection it is given.
 *
 * The operator console, the CLI and the setup flow each wrote this statement -- the setup flow over a
 * bare `pg.Client` before any pool exists -- so the values a new Site starts with were stated three
 * times. The caller normalizes and validates its input and owns the transaction; this owns the row.
 */
export async function insertPhiSite(db: Pick<PoolClient, "query">, input: PhiSiteInsertInput) {
  const name = readPhiSiteName(input.name);
  const { rows } = await db.query<SiteRow>(
    `INSERT INTO phis.sites (
       key,
       name,
       hostname,
       default_locale,
       available_locales,
       time_zone,
       flags,
       theme,
       public_base_url,
       mail_from,
       mail_from_name,
       support_email,
       contact_recipient,
       form_guard_secret
     )
     VALUES ($1, $2, $3, $4, $5::varchar(8)[], $12, $6, '{}'::jsonb, $7, $8, $9, $10, $10, $11)
     RETURNING id, key, name, hostname, flags, public_base_url, support_email, default_locale,
               available_locales, time_zone, users_access_log_days, mail_from, contact_recipient`,
    [
      input.key,
      name,
      input.hostname,
      input.defaultLocale,
      input.availableLocales,
      SITE_FLAG_ACTIVE,
      input.publicBaseUrl,
      `no-reply@${input.mailHost}`,
      name,
      input.supportEmail,
      randomBytes(32).toString("hex"),
      input.timeZone ?? "UTC",
    ],
  );
  const created = rows[0];
  if (!created) throw new Error(`Site ${input.key} could not be created.`);
  await db.query(
    `INSERT INTO phis.site_auth_config (site_id)
     VALUES ($1)
     ON CONFLICT (site_id) DO NOTHING`,
    [created.id],
  );
  await insertPhisBillingSeries(db, {
    id: randomUUID(), siteId: created.id, key: PHIS_BILLING_CUSTOMER_NUMBER_SERIES_KEY, label: "Customer numbers",
    template: phiSiteCustomerNumberTemplate(input.key), reset: "yearly", kinds: [], sources: [],
  });
  return mapSiteRow(created);
}

/** `mediaQuotaBytes` is the operator's limit on the Site's media library (`phis site add --media-quota-bytes`). */
export async function createPhiCliSite(pool: Pool, input: PhiSiteInsertInput & { mediaQuotaBytes?: number | null }) {
  return withPoolTransaction(pool, async (client) => {
    const site = await insertPhiSite(client, input);
    if (input.mediaQuotaBytes != null) await setSiteMediaLimitWithDb(client, site.id, input.mediaQuotaBytes);
    return site;
  });
}

/**
 * The rows that go ahead of a Site's own removal, in the same transaction: each holds another of the Site's
 * rows by a key the cascade would be refused by, since it reaches the held row in a statement of its own
 * first. What a Private CDN file requires holds its product (an immediate NO ACTION key, so that a required
 * product is never removed from under a gated file), a content version holds its Asset and a reference of
 * the CMS index its Asset or Page (both `ON DELETE RESTRICT`).
 */
export async function deletePhiSiteRowsAheadOfCascade(db: Pick<PoolClient, "query">, where: { siteId: number } | { siteKey: string }) {
  const site = "siteId" in where ? "s.id = $1" : "s.key = $1";
  const values = ["siteId" in where ? where.siteId : where.siteKey];
  await db.query(
    `DELETE FROM phis.site_cdn_file_requirements r
      USING phis.site_cdn_files f
      JOIN phis.sites s ON s.id = f.site_id
      WHERE r.file_id = f.id AND ${site}`,
    values,
  );
  for (const table of ["site_cms_references", "site_content"]) {
    await db.query(`DELETE FROM phis.${table} t USING phis.sites s WHERE t.site_id = s.id AND ${site}`, values);
  }
}

/** Rows that keep a Site from being removed; `rows` is null where only the database's refusal names the table. */
export type PhisSiteDeletionBlocker = { table: string; rows: number | null };

/**
 * Whether removing the Site's row would go through, found out by removing it in a transaction that is rolled
 * back: nothing outside the database may be given up for a Site the database then keeps. Answers nothing
 * where it would, and otherwise what holds it, from the keys that refer to the Site and keep their rows.
 */
export async function readPhisSiteDeletionBlockers(pool: Pool, siteId: number): Promise<PhisSiteDeletionBlocker[]> {
  const client = await pool.connect();
  let refusal: { schema?: string; table?: string } | null = null;
  try {
    await client.query("BEGIN");
    await deletePhiSiteRowsAheadOfCascade(client, { siteId });
    await client.query(`DELETE FROM phis.sites WHERE id = $1`, [siteId]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  } catch (error) {
    // Class 23: a constraint refused it. Anything else is a fault and not an answer.
    if (!(error as { code?: string }).code?.startsWith("23")) throw error;
    refusal = error as { schema?: string; table?: string };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
  if (!refusal) return [];

  const keys = await pool.query<{ table_name: string; column_name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS table_name, quote_ident(a.attname) AS column_name
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.contype = 'f' AND k.confrelid = 'phis.sites'::regclass
        AND k.confdeltype IN ('a', 'r') AND cardinality(k.conkey) = 1
      ORDER BY 1`,
  );
  const blockers: PhisSiteDeletionBlocker[] = [];
  for (const key of keys.rows) {
    const { rows } = await pool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM ${key.table_name} WHERE ${key.column_name} = $1`,
      [siteId],
    );
    if (rows[0]!.total > 0) blockers.push({ table: key.table_name, rows: rows[0]!.total });
  }
  return blockers.length > 0 ? blockers : [{ table: `${refusal.schema}.${refusal.table}`, rows: null }];
}

export function formatPhisSiteDeletionBlockers(blockers: readonly PhisSiteDeletionBlocker[]) {
  return blockers.map(({ table, rows }) => (rows === null ? `rows in ${table}` : `${rows}  rows in ${table}`));
}

export async function deletePhiCliSiteByKey(pool: Pool, siteKey: string) {
  return withPoolTransaction(pool, async (client) => {
    await deletePhiSiteRowsAheadOfCascade(client, { siteKey });
    const { rows } = await client.query<{ key: string; hostname: string }>(
      `DELETE FROM phis.sites
       WHERE key = $1
       RETURNING key, hostname`,
      [siteKey],
    );
    return rows[0] ?? null;
  });
}

export async function listPhiCliSites(pool: Pool) {
  const { rows } = await pool.query<SiteRow>(
    `SELECT id, key, name, hostname, flags, public_base_url, support_email, default_locale,
            available_locales, time_zone, users_access_log_days, mail_from, contact_recipient
     FROM phis.sites
     ORDER BY id`,
  );
  return rows.map(mapSiteRow);
}

export async function getPhiCliSiteByKey(pool: Pool, siteKey: string) {
  const { rows } = await pool.query<SiteRow>(
    `SELECT id, key, name, hostname, flags, public_base_url, support_email, default_locale,
            available_locales, time_zone, users_access_log_days, mail_from, contact_recipient
     FROM phis.sites
     WHERE key = $1
     LIMIT 1`,
    [siteKey],
  );
  return rows[0] ? mapSiteRow(rows[0]) : null;
}

/**
 * The sender a Site's mail goes out with, as `src/lib/notifications/deliver.ts` reads it: `mail_from` and
 * `mail_from_name` of its row. For `phis email test --site`.
 */
export async function getPhiCliSiteMailSender(pool: Pool, siteKey: string) {
  const { rows } = await pool.query<{ mail_from: string; mail_from_name: string }>(
    "SELECT mail_from, mail_from_name FROM phis.sites WHERE key = $1 LIMIT 1",
    [siteKey],
  );
  return rows[0] ? { mailFrom: rows[0].mail_from, mailFromName: rows[0].mail_from_name } : null;
}

export async function updatePhiCliSite(pool: Pool, input: {
  siteKey: string;
  name?: string;
  hostname?: string;
  publicBaseUrl?: string;
  supportEmail?: string;
  timeZone?: string;
  usersAccessLogDays?: number;
  mailFrom: string;
  mailFromName: string;
  contactRecipient: string;
}) {
  // A name that is given is the sender's name too; one that is not stays as stored.
  const name = input.name === undefined ? null : readPhiSiteName(input.name);
  const { rows } = await pool.query<SiteRow>(
    `UPDATE phis.sites
     SET name = COALESCE($2, name),
         hostname = COALESCE($3, hostname),
         public_base_url = COALESCE($4, public_base_url),
         support_email = COALESCE($5, support_email),
         mail_from = $6,
         mail_from_name = $7,
         contact_recipient = $8,
         time_zone = COALESCE($9, time_zone),
         users_access_log_days = COALESCE($10::smallint, users_access_log_days),
         updated_at = NOW()
     WHERE key = $1
     RETURNING id, key, name, hostname, flags, public_base_url, support_email, default_locale,
               available_locales, time_zone, users_access_log_days, mail_from, contact_recipient`,
    [
      input.siteKey,
      name,
      input.hostname ?? null,
      input.publicBaseUrl ?? null,
      input.supportEmail ?? null,
      input.mailFrom,
      name ?? input.mailFromName,
      input.contactRecipient,
      input.timeZone ?? null,
      input.usersAccessLogDays ?? null,
    ],
  );
  return rows[0] ? mapSiteRow(rows[0]) : null;
}

export async function setPhiCliSiteEnabled(pool: Pool, siteKey: string, enabled: boolean) {
  const { rows } = await pool.query<{ key: string; flags: number }>(
    `UPDATE phis.sites
     SET flags = CASE
           WHEN $2 THEN flags | $3
           ELSE flags & ~$3
         END,
         updated_at = NOW()
     WHERE key = $1
     RETURNING key, flags`,
    [siteKey, enabled, SITE_FLAG_ACTIVE],
  );
  const site = rows[0];
  return site ? { key: site.key, enabled: (site.flags & SITE_FLAG_ACTIVE) !== 0 } : null;
}

export async function addPhiCliSiteLocale(pool: Pool, siteKey: string, locale: string) {
  return withPoolTransaction(pool, async (client) => {
    const { rows } = await client.query<{
      key: string;
      default_locale: string;
      available_locales: string[] | null;
    }>(
      `SELECT key, default_locale, available_locales
       FROM phis.sites
       WHERE key = $1
       LIMIT 1
       FOR UPDATE`,
      [siteKey],
    );
    const site = rows[0];
    if (!site) return null;
    const availableLocales = Array.from(
      new Set([site.default_locale, ...(site.available_locales ?? []), locale]),
    );
    const { rows: updatedRows } = await client.query<{
      key: string;
      available_locales: string[] | null;
    }>(
      `UPDATE phis.sites
       SET available_locales = $2::varchar(8)[],
           updated_at = NOW()
       WHERE key = $1
       RETURNING key, available_locales`,
      [siteKey, availableLocales],
    );
    const updated = updatedRows[0];
    return updated
      ? { key: updated.key, availableLocales: updated.available_locales ?? availableLocales }
      : null;
  });
}

/**
 * A Site's default and available locales, as one write the Admin's locale page
 * (`/api/site/admin/locales`, through `updateSiteLocales`) and `phis site set --default-locale` /
 * `phis site locale del` share. `supportedLocales` is the installation's `translation.supportedLocales`
 * as the caller reads it.
 *
 * What may be stored is `selectPhiSiteLocales`' to say: a locale the Site may not offer is refused by name,
 * one it holds already is kept, and the default is put first. Taking a locale out of the list deletes
 * nothing: its translations and the content written in it stay in the stores, and putting it back brings
 * them back.
 */
export async function writePhiSiteLocalesWithDb(
  db: Pick<PoolClient, "query">,
  input: { siteId: number; defaultLocale: string; availableLocales: readonly string[]; supportedLocales: readonly string[] },
) {
  const { rows: [held] } = await db.query<{ default_locale: string; available_locales: string[] | null }>(
    "SELECT default_locale, available_locales FROM phis.sites WHERE id = $1",
    [input.siteId],
  );
  if (!held) {
    throw new Error("Site not found.");
  }
  const { defaultLocale, availableLocales } = selectPhiSiteLocales({
    ...input,
    heldLocales: [held.default_locale, ...(held.available_locales ?? [])],
  });
  const { rows } = await db.query<{ key: string }>(
    `UPDATE phis.sites
     SET default_locale = $2,
         available_locales = $3::varchar(8)[],
         updated_at = NOW()
     WHERE id = $1
     RETURNING key`,
    [input.siteId, defaultLocale, availableLocales],
  );
  if (!rows[0]) {
    throw new Error("Site not found.");
  }
  return { key: rows[0].key, defaultLocale, availableLocales };
}
