import "server-only";

import {
  isPhisSiteCacheReadCurrent,
  notePhisSiteCacheInvalidation,
  readPhisSiteCacheGeneration,
  refreshPhisSiteCachesIfStale,
  registerPhisSiteCacheInvalidator,
} from "@/db/site-cache-signal";
import { getPool } from "@/lib/db";

export type SiteConfigRecord = {
  siteId: number;
  hostname: string;
  publicBaseUrl: string;
  mailFrom: string;
  mailFromName: string;
  supportEmail: string;
  contactRecipient: string;
  customerNumberPrefix: string | null;
  formGuardSecret: string;
};

const siteConfigCache = new Map<number, SiteConfigRecord | null>();

// Another process changed a Site's row (`phis site set` on any instance): see `site-cache-signal.ts`.
registerPhisSiteCacheInvalidator((siteIds) => {
  for (const siteId of siteIds) siteConfigCache.delete(siteId);
});

export function clearSiteConfigCache(siteId?: number) {
  if (typeof siteId === "number" && Number.isInteger(siteId) && siteId > 0) {
    notePhisSiteCacheInvalidation([siteId]);
    siteConfigCache.delete(siteId);
    return;
  }

  notePhisSiteCacheInvalidation();
  siteConfigCache.clear();
}

function mapSiteConfigRow(
  row: {
    id: number;
    hostname: string;
    public_base_url: string;
    mail_from: string;
    mail_from_name: string;
    support_email: string;
    contact_recipient: string;
    customer_number_prefix: string | null;
    form_guard_secret: string;
  },
): SiteConfigRecord {
  return {
    siteId: row.id,
    hostname: row.hostname,
    publicBaseUrl: row.public_base_url,
    mailFrom: row.mail_from,
    mailFromName: row.mail_from_name,
    supportEmail: row.support_email,
    contactRecipient: row.contact_recipient,
    customerNumberPrefix: row.customer_number_prefix,
    formGuardSecret: row.form_guard_secret,
  };
}

export async function getSiteConfigBySiteId(siteId: number) {
  await refreshPhisSiteCachesIfStale();
  if (siteConfigCache.has(siteId)) {
    return siteConfigCache.get(siteId) ?? null;
  }

  const startedAt = readPhisSiteCacheGeneration();
  const pool = getPool();
  const { rows } = await pool.query<{
    id: number;
    hostname: string;
    public_base_url: string;
    mail_from: string;
    mail_from_name: string;
    support_email: string;
    contact_recipient: string;
    customer_number_prefix: string | null;
    form_guard_secret: string;
  }>(
    `SELECT id,
            hostname,
            public_base_url,
            mail_from,
            mail_from_name,
            support_email,
            contact_recipient,
            customer_number_prefix,
            form_guard_secret
     FROM phis.sites
     WHERE id = $1
     LIMIT 1`,
    [siteId],
  );

  const config = rows[0] ? mapSiteConfigRow(rows[0]) : null;
  // Read before an invalidation of this Site that came while the query ran: answered, not kept.
  if (isPhisSiteCacheReadCurrent(siteId, startedAt)) siteConfigCache.set(siteId, config);
  return config;
}
