import "server-only";

import { getPool, withTransaction } from "@/lib/db";
import { getPhisConfigSync } from "@/lib/config";
import { resolvePhiSiteSourceLocale } from "@/lib/config-files";
import { PHI_CANONICAL_SOURCE_LOCALE, resolvePhiLocaleCapability, resolvePhiSupportedLocaleCode } from "@/lib/locale";
import { SITE_FLAG_ACTIVE } from "@/lib/site-flags";
import { clearSiteConfigCache } from "@/db/site-config";
import {
  isPhisSiteCacheReadCurrent,
  readPhisSiteCacheGeneration,
  refreshPhisSiteCachesIfStale,
  registerPhisSiteCacheInvalidator,
} from "@/db/site-cache-signal";
import { getMediaAssetsByIds } from "@/db/media";
import { getConfiguredTranslationSupportedLocalesSync } from "@/lib/translation-locale-options";
import {
  countPhisSiteStoredObjects,
  formatPhisSiteKeptObjects,
  formatPhisSiteStoredObjectCounts,
  hasPhisSiteStoredObjects,
  readPhisSiteStoredObjects,
} from "@/db/cli-site-objects.mts";
import { deletePhiSiteRowsAheadOfCascade, insertPhiSite, writePhiSiteLocalesWithDb } from "@/db/cli-sites.mts";
import { normalizePhiEmail, normalizePhiSiteKey } from "@/lib/helpers/normalize";
import { phiPrepared } from "@/lib/db-prepared";
import { readPhiSiteName } from "@/lib/helpers/site-name";
import { buildMailHost, normalizeHostname } from "@/lib/mail-host.mts";

export type SiteRecord = {
  id: number;
  key: string;
  name: string;
  sourceLocale: string;
  defaultLocale: string;
  flags: number;
  /**
   * Where this Site answers from, as the outside world reaches it.
   *
   * Read with the rest of the row rather than looked up where it is needed: everything Core addresses
   * is Site-relative, so whoever has to leave the Site -- a listing another Core fetches, a link in a
   * mail, a picture in a feed -- would otherwise ask for the Site again to learn its name.
   */
  publicBaseUrl: string;
  /**
   * The IANA zone the Site keeps its calendar in, as `phis site set --time-zone` stored it: canonical
   * spelling, `UTC` by the column's default. Read with the row for the reason `publicBaseUrl` is: an
   * Add-on's request context hands it on (`site.timeZone`), and asking for it there would be a second
   * query on every Add-on request.
   */
  timeZone: string;
  /**
   * The locale codes the Site publishes in, default locale first, as `readSiteAvailableLocales` lists
   * them. Read with the row for the reason `timeZone` is: the entry routes, search, the Add-on dispatcher
   * and the translation readers all need it on the request's path, and each asking for it again was one
   * more query per request (per field group, in the entry reader).
   */
  availableLocales: string[];
};

export type SiteLocaleOption = {
  code: string;
  label: string;
};

export type SiteListRecord = {
  id: number;
  key: string;
  name: string;
  hostname: string;
  publicBaseUrl: string;
  supportEmail: string;
  defaultLocale: string;
  availableLocales: SiteLocaleOption[];
  flags: number;
};

export type SiteRuntimeConfig = {
  publicUrl: string;
  key: string;
  name: string;
  hostname: string;
  defaultLocale: string;
  availableLocales: SiteLocaleOption[];
  /**
   * The IANA zone the Site's dates and times are shown in. One zone for the server render and the
   * browser, because the two format the same instant and a reader's page is hydrated against the
   * server's text: a zone that differed between them changed the words under the reader's eyes.
   */
  timeZone: string;
  theme: Record<string, unknown>;
  themeRevision: {
    publishedRevisionId: number | null;
    workingDraftRevisionId: number | null;
  };
};


const siteByKeyCache = new Map<string, SiteRecord | null>();
/**
 * Which key a Site id names, and the zone it keeps its calendar in. The notification drain and the
 * event drain ask this for every row they work through, and a drain of five hundred rows asked the same
 * question five hundred times; the event drain and the scheduler hand the zone on to an Add-on's event
 * and job context.
 */
const siteIdentityCache = new Map<number, { id: number; key: string; timeZone: string }>();

// Another process changed a Site's row (`phis site set` on any instance): see `site-cache-signal.ts`.
registerPhisSiteCacheInvalidator((siteIds) => {
  const changed = new Set(siteIds);
  for (const [key, site] of siteByKeyCache) {
    if (!site || changed.has(site.id)) siteByKeyCache.delete(key);
  }
  for (const siteId of siteIds) siteIdentityCache.delete(siteId);
});

function mapSiteRow(
  row: {
    id: number; key: string; name: string; default_locale: string; flags: number;
    public_base_url: string; time_zone: string; available_locales: string[] | null;
  },
): SiteRecord {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    sourceLocale: resolvePhiSiteSourceLocale(getPhisConfigSync(), row.key),
    defaultLocale: row.default_locale,
    flags: row.flags,
    publicBaseUrl: row.public_base_url,
    timeZone: row.time_zone,
    availableLocales: joinSiteLocaleCodes(row.default_locale, row.available_locales),
  };
}

/** The default locale first, then the configured ones, deduplicated; the list `readSiteAvailableLocales` answers. */
function joinSiteLocaleCodes(defaultLocale: string, available: string[] | null) {
  return Array.from(new Set([
    defaultLocale,
    ...(Array.isArray(available) ? available : []),
  ].filter(Boolean)));
}

function mapSiteListRow(
  row: {
    id: number;
    key: string;
    name: string;
    hostname: string;
    public_base_url: string;
    support_email: string;
    default_locale: string;
    available_locales: string[] | null;
    flags: number;
  },
): SiteListRecord {
  const localeCodes = Array.isArray(row.available_locales)
    ? row.available_locales
    : [row.default_locale];

  return {
    id: row.id,
    key: row.key,
    name: row.name,
    hostname: row.hostname,
    publicBaseUrl: row.public_base_url,
    supportEmail: row.support_email,
    defaultLocale: row.default_locale,
    availableLocales: buildLocaleOptions(localeCodes),
    flags: row.flags,
  };
}

function capitalizeLocaleLabel(value: string) {
  if (!value) {
    return value;
  }

  return value.charAt(0).toLocaleUpperCase() + value.slice(1);
}


/*
 * A language's own name for itself does not change while the process runs, and building the formatter
 * that knows it is the expensive part. The set of locales is closed by the locale capabilities, so the
 * map stays as small as that list.
 */
const LOCALE_LABELS = new Map<string, string>();

function buildLocaleLabel(code: string) {
  const normalized = code.trim();
  if (!normalized) {
    return code.toUpperCase();
  }
  const known = LOCALE_LABELS.get(normalized);
  if (known !== undefined) {
    return known;
  }

  let label: string;
  try {
    const display = new Intl.DisplayNames([normalized], { type: "language" }).of(normalized);
    label = display ? capitalizeLocaleLabel(display) : normalized.toUpperCase();
  } catch {
    label = normalized.toUpperCase();
  }
  LOCALE_LABELS.set(normalized, label);
  return label;
}

/** The configured locales, normalized, deduplicated and defaulted; the list every reader agrees on. */
function normalizeLocaleCodes(codes: string[]) {
  const normalizedCodes = codes
    .map((code) => resolvePhiLocaleCapability(code)?.locale)
    .filter((code): code is string => Boolean(code));
  return Array.from(new Set(normalizedCodes.length > 0 ? normalizedCodes : [PHI_CANONICAL_SOURCE_LOCALE]));
}

function buildLocaleOptions(codes: string[]) {
  return normalizeLocaleCodes(codes).map((code) => ({
    code,
    label: buildLocaleLabel(code),
  }));
}

function normalizeConfiguredSiteLocaleCode(input: string) {
  return resolvePhiSupportedLocaleCode(input, getConfiguredTranslationSupportedLocalesSync());
}

function normalizeSiteLocaleCodes(defaultLocale: string, availableLocales: string[]) {
  const normalizedDefaultLocale = normalizeConfiguredSiteLocaleCode(defaultLocale);
  const normalizedAvailableLocales = availableLocales
    .map(normalizeConfiguredSiteLocaleCode)
    .filter(Boolean);

  return {
    defaultLocale: normalizedDefaultLocale,
    availableLocales: Array.from(new Set([normalizedDefaultLocale, ...normalizedAvailableLocales].filter(Boolean))),
  };
}

export async function getSiteByKey(input: string) {
  const key = normalizePhiSiteKey(input);
  if (!key) {
    return null;
  }

  await refreshPhisSiteCachesIfStale();
  if (siteByKeyCache.has(key)) {
    return siteByKeyCache.get(key) ?? null;
  }

  const startedAt = readPhisSiteCacheGeneration();
  const pool = getPool();
  const { rows } = await pool.query<
    {
      id: number; key: string; name: string; default_locale: string; flags: number;
      public_base_url: string; time_zone: string; available_locales: string[] | null;
    }
  >(
    `SELECT id, key, name, default_locale, flags, public_base_url, time_zone, available_locales
     FROM phis.sites
     WHERE key = $1
       AND (flags & $2) <> 0
     LIMIT 1`,
    [key, SITE_FLAG_ACTIVE],
  );

  const site = rows[0] ? mapSiteRow(rows[0]) : null;
  /*
   * Only a Site is remembered. The key comes from a request header on routes anybody can reach, and a
   * cache that remembered every miss too grew by one entry per made-up key, for the life of the process.
   */
  if (site && isPhisSiteCacheReadCurrent(site.id, startedAt)) {
    siteByKeyCache.set(key, site);
  }
  return site;
}

/**
 * A Site's id, key and time zone, with no judgement attached.
 *
 * Deliberately without the active filter `getSiteByKey` applies: the caller is Add-on event delivery,
 * which is working through rows that were written when the Site was whatever it was, and dropping the
 * Site here would turn a delivery into a silent no-op rather than the failure it is. Naming the Site is
 * not the place to decide whether it may be served.
 */
export async function getSiteIdentityById(siteId: number) {
  await refreshPhisSiteCachesIfStale();
  const held = siteIdentityCache.get(siteId);
  if (held) {
    return held;
  }
  const startedAt = readPhisSiteCacheGeneration();
  const { rows } = await getPool().query<{ id: number; key: string; time_zone: string }>(
    `SELECT id, key, time_zone FROM phis.sites WHERE id = $1 LIMIT 1`,
    [siteId],
  );
  const row = rows[0];
  const identity = row ? { id: row.id, key: row.key, timeZone: row.time_zone } : null;
  /*
   * A key is never renamed, so the pair holds until the Site's row changes; a deleted Site is dropped
   * below. The zone is held as `getSiteByKey` holds it with the rest of the row: changed by `phis site
   * set` in another process, it is seen within seconds through the Site's change marker
   * (`site-cache-signal.ts`). A read the Site was invalidated during is answered, not kept.
   */
  if (identity && isPhisSiteCacheReadCurrent(siteId, startedAt)) {
    siteIdentityCache.set(siteId, identity);
  }
  return identity;
}

export async function listSites() {
  const pool = getPool();
  const { rows } = await pool.query<{
    id: number;
    key: string;
    name: string;
    hostname: string;
    public_base_url: string;
    support_email: string;
    default_locale: string;
    available_locales: string[] | null;
    flags: number;
  }>(
    `SELECT id,
            key,
            name,
            hostname,
            public_base_url,
            support_email,
            default_locale,
            available_locales,
            flags
     FROM phis.sites
     ORDER BY id`,
  );

  return rows.map(mapSiteListRow);
}

/** The fields creating a Site and saving its settings share, normalized; refuses an incomplete or unusable set. */
function readPhiSiteFields(input: {
  name: string;
  hostname: string;
  publicBaseUrl: string;
  defaultLocale: string;
  availableLocales: string[];
  supportEmail: string;
}) {
  const name = input.name.trim() ? readPhiSiteName(input.name) : "";
  const hostname = normalizeHostname(input.hostname);
  const publicBaseUrl = input.publicBaseUrl.trim();
  const { defaultLocale, availableLocales } = normalizeSiteLocaleCodes(
    input.defaultLocale,
    input.availableLocales,
  );
  const supportEmail = normalizePhiEmail(input.supportEmail);

  if (!name || !hostname || !publicBaseUrl || !defaultLocale || !supportEmail) {
    throw new Error("Please complete all site fields.");
  }

  try {
    new URL(publicBaseUrl);
  } catch {
    throw new Error("Please provide a valid public base URL.");
  }

  const mailHost = buildMailHost(hostname, publicBaseUrl);
  if (!mailHost) {
    throw new Error("A valid hostname or public base URL is required.");
  }

  return { name, hostname, publicBaseUrl, defaultLocale, availableLocales, supportEmail, mailHost };
}

export async function createSite(input: {
  key: string;
  name: string;
  hostname: string;
  publicBaseUrl: string;
  defaultLocale: string;
  availableLocales: string[];
  supportEmail: string;
}) {
  const key = normalizePhiSiteKey(input.key);
  if (!key) {
    throw new Error("Please complete all site fields.");
  }
  const { name, hostname, publicBaseUrl, defaultLocale, availableLocales, supportEmail, mailHost } =
    readPhiSiteFields(input);

  await withTransaction((client) => insertPhiSite(client, {
    key,
    name,
    hostname,
    publicBaseUrl,
    defaultLocale,
    availableLocales,
    supportEmail,
    mailHost,
  }));

  siteByKeyCache.delete(key);
  clearSiteConfigCache();
}

export async function updateSiteSettings(input: {
  id: number;
  name: string;
  hostname: string;
  publicBaseUrl: string;
  defaultLocale: string;
  availableLocales: string[];
  supportEmail: string;
}) {
  const siteId = input.id;
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }
  const { name, hostname, publicBaseUrl, defaultLocale, availableLocales, supportEmail, mailHost } =
    readPhiSiteFields(input);

  const pool = getPool();
  const existing = await pool.query<{
    key: string;
    hostname: string;
    default_locale: string;
  }>(
    `SELECT key, hostname, default_locale
     FROM phis.sites
     WHERE id = $1
     LIMIT 1`,
    [siteId],
  );

  const previous = existing.rows[0];
  if (!previous) {
    throw new Error("Site not found.");
  }

  if (previous.default_locale !== defaultLocale) {
    throw new Error("The default locale cannot be changed after a site has been created.");
  }

  await pool.query(
    `UPDATE phis.sites
        SET name = $2,
            hostname = $3,
            default_locale = $4,
            available_locales = $5::varchar(8)[],
            public_base_url = $6,
            mail_from = $7,
            mail_from_name = $2,
            support_email = $8,
            contact_recipient = $8,
            updated_at = NOW()
      WHERE id = $1
      RETURNING key, hostname`,
    [
      siteId,
      name,
      hostname,
      defaultLocale,
      availableLocales,
      publicBaseUrl,
      `no-reply@${mailHost}`,
      supportEmail,
    ],
  );

  siteByKeyCache.delete(previous.key);
  clearSiteConfigCache(siteId);
}

/**
 * The zone a Site keeps its calendar in, in its canonical spelling (`normalizePhiTimeZone` decides). For
 * the site import's settings; `phis site set --time-zone` writes the same column.
 */
export async function updateSiteTimeZone(siteId: number, timeZone: string) {
  const { rows } = await getPool().query<{ key: string }>(
    `UPDATE phis.sites SET time_zone = $2, updated_at = NOW() WHERE id = $1 RETURNING key`,
    [siteId, timeZone],
  );
  if (!rows[0]) {
    throw new Error("Site not found.");
  }
  siteByKeyCache.delete(rows[0].key);
  siteIdentityCache.delete(siteId);
  clearSiteConfigCache(siteId);
}

/**
 * The settings `phis site import` carries, in one transaction: name (also the sender's name), support
 * address (also the contact recipient), time zone and locales -- never the address the Site answers at or
 * sends from. Locales are written as the Site's locale settings write them (`writePhiSiteLocalesWithDb`);
 * the caller decides which, the plan having refused one the installation does not support.
 */
export async function updateSiteTransferSettings(input: {
  siteId: number;
  name: string;
  supportEmail: string;
  timeZone: string;
  defaultLocale: string;
  availableLocales: string[];
}) {
  const name = readPhiSiteName(input.name);
  const supportEmail = normalizePhiEmail(input.supportEmail);
  if (!supportEmail) {
    throw new Error("A Site needs a support address.");
  }
  const key = await withTransaction(async (client) => {
    const { rows } = await client.query<{ key: string }>(
      `UPDATE phis.sites
          SET name = $2,
              mail_from_name = $2,
              support_email = $3,
              contact_recipient = $3,
              time_zone = $4,
              updated_at = NOW()
        WHERE id = $1
        RETURNING key`,
      [input.siteId, name, supportEmail, input.timeZone],
    );
    if (!rows[0]) {
      throw new Error("Site not found.");
    }
    await writePhiSiteLocalesWithDb(client, {
      siteId: input.siteId,
      defaultLocale: input.defaultLocale,
      availableLocales: input.availableLocales,
      supportedLocales: getConfiguredTranslationSupportedLocalesSync(),
    });
    return rows[0].key;
  });
  siteByKeyCache.delete(key);
  siteIdentityCache.delete(input.siteId);
  clearSiteConfigCache(input.siteId);
}

export async function updateSiteLocales(input: {
  siteId: number;
  defaultLocale: string;
  availableLocales: string[];
}) {
  if (!Number.isInteger(input.siteId) || input.siteId <= 0) {
    throw new Error("A valid site id is required.");
  }

  const updated = await writePhiSiteLocalesWithDb(getPool(), {
    siteId: input.siteId,
    defaultLocale: input.defaultLocale,
    availableLocales: input.availableLocales,
    supportedLocales: getConfiguredTranslationSupportedLocalesSync(),
  });

  siteByKeyCache.delete(updated.key);
  clearSiteConfigCache(input.siteId);

  return {
    defaultLocale: updated.defaultLocale,
    availableLocales: buildLocaleOptions(updated.availableLocales),
  };
}

export async function deleteSite(siteIdInput: number) {
  const siteId = siteIdInput;
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error("A valid site id is required.");
  }

  const pool = getPool();
  const existing = await pool.query<{
    key: string;
    hostname: string;
  }>(
    `SELECT key, hostname
     FROM phis.sites
     WHERE id = $1
     LIMIT 1`,
    [siteId],
  );

  const site = existing.rows[0];
  if (!site) {
    throw new Error("Site not found.");
  }

  // The same guard `phis site del` has; removing the objects themselves is that command's `--force`.
  const stored = await readPhisSiteStoredObjects(pool, siteId);
  const counts = countPhisSiteStoredObjects(stored);
  const kept = { billingDocuments: stored.billingDocuments };
  if (hasPhisSiteStoredObjects(counts)) {
    throw new Error(
      `Site ${site.key} was not deleted; it has stored objects that would stay behind: `
      + `${[...formatPhisSiteStoredObjectCounts(counts), ...formatPhisSiteKeptObjects(kept)].join(", ")}. `
      + `Delete it with: phis site del --key ${site.key} --force`,
    );
  }

  await withTransaction(async (client) => {
    await deletePhiSiteRowsAheadOfCascade(client, { siteId });
    await client.query(`DELETE FROM phis.sites WHERE id = $1`, [siteId]);
  });

  siteByKeyCache.delete(site.key);
  siteIdentityCache.delete(siteId);
  clearSiteConfigCache(siteId);
  return kept;
}

function mapSiteRuntimeConfigRow(
  row: {
    public_base_url: string;
    key: string;
    name: string;
    hostname: string;
    default_locale: string;
    available_locales: string[] | null;
    time_zone: string;
    theme: Record<string, unknown> | null;
    theme_published_revision_id: number | null;
    theme_working_draft_revision_id: number | null;
  },
): SiteRuntimeConfig {
  const availableLocaleCodes = Array.isArray(row.available_locales)
    ? row.available_locales
    : [row.default_locale];

  return {
    publicUrl: row.public_base_url,
    key: row.key,
    name: row.name,
    hostname: row.hostname,
    defaultLocale: row.default_locale,
    availableLocales: buildLocaleOptions(availableLocaleCodes),
    timeZone: row.time_zone,
    theme: row.theme && typeof row.theme === "object" ? row.theme : {},
    themeRevision: {
      publishedRevisionId: row.theme_published_revision_id,
      workingDraftRevisionId: row.theme_working_draft_revision_id,
    },
  };
}

/**
 * The locale codes a Site publishes in, and nothing else about it.
 *
 * For callers that hold no `SiteRecord` (the CLI, jobs); a request path reads `SiteRecord.availableLocales`
 * instead, which came with the row. `getSiteRuntimeConfig` has them, along with
 * the theme, the logo and a revision join -- far too much to ask for a list of language codes.
 *
 * The default locale leads, and is included even where the column somehow is not: a Site always publishes
 * in its own default language, and a caller offering the list would otherwise offer everything but it.
 */
export async function readSiteAvailableLocales(siteId: number) {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return [];
  }
  const { rows } = await getPool().query<{
    default_locale: string;
    available_locales: string[] | null;
  }>(
    `SELECT sites.default_locale, sites.available_locales
     FROM phis.sites AS sites
     WHERE sites.id = $1
     LIMIT 1`,
    [siteId],
  );
  const row = rows[0];
  if (!row) {
    return [];
  }
  return joinSiteLocaleCodes(row.default_locale, row.available_locales);
}

/**
 * The locale codes a Site serves, exactly as `getSiteRuntimeConfig` lists them, from the one column.
 *
 * For the reads every page render makes -- the viewer, the request locale -- which need the list and
 * nothing else: the runtime config also joins the theme scope and resolves each Asset-bound logo.
 * Normalized and defaulted the same way, so a caller switching over sees the same list.
 */
export async function readSiteLocaleCodes(siteId: number) {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return null;
  }
  const { rows } = await getPool().query<{ default_locale: string; available_locales: string[] | null }>(phiPrepared(
    `SELECT default_locale, available_locales
     FROM phis.sites
     WHERE id = $1
       AND (flags & $2) <> 0
     LIMIT 1`,
    [siteId, SITE_FLAG_ACTIVE],
  ));
  const row = rows[0];
  if (!row) {
    return null;
  }
  return normalizeLocaleCodes(
    Array.isArray(row.available_locales) ? row.available_locales : [row.default_locale],
  );
}

export async function getSiteRuntimeConfig(siteId: number) {
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return null;
  }

  const pool = getPool();
  const { rows } = await pool.query<{
    public_base_url: string;
    key: string;
    name: string;
    hostname: string;
    default_locale: string;
    available_locales: string[] | null;
    time_zone: string;
    theme: Record<string, unknown> | null;
    theme_published_revision_id: number | null;
    theme_working_draft_revision_id: number | null;
  }>(phiPrepared(
    `SELECT sites.key,
            sites.name,
            sites.hostname,
            sites.public_base_url,
            sites.default_locale,
            sites.available_locales,
            sites.time_zone,
            sites.theme,
            theme_scope.published_revision_id AS theme_published_revision_id,
            theme_scope.working_draft_revision_id AS theme_working_draft_revision_id
     FROM phis.sites AS sites
     LEFT JOIN phis.site_theme_scopes AS theme_scope
       ON theme_scope.site_id = sites.id
      AND theme_scope.key = 'default'
     WHERE sites.id = $1
       AND (sites.flags & $2) <> 0
     LIMIT 1`,
    [siteId, SITE_FLAG_ACTIVE],
  ));

  const config = rows[0] ? mapSiteRuntimeConfigRow(rows[0]) : null;
  if (!config) {
    return null;
  }

  const theme = config.theme && typeof config.theme === "object" ? { ...config.theme } : {};
  const brand =
    theme && typeof theme.brand === "object" && theme.brand !== null
      ? { ...(theme.brand as Record<string, unknown>) }
      : null;

  /*
   * The Logo is one picture per mode, and the Signet is one square for the tab and the home screen. Each
   * Asset-bound one gets its delivered address with the revision, and the first alt text an Asset carries
   * stands in where the Brand states none. The Signet also carries what the Asset records of itself --
   * its media type and its pixel size -- so the head can say them without fetching the picture; a value
   * the Asset does not hold is left out, never guessed.
   */
  const logos = brand && typeof brand.logo === "object" && brand.logo !== null
    ? { ...(brand.logo as Record<string, unknown>) }
    : null;
  const signet = brand && typeof brand.signet === "object" && brand.signet !== null
    ? { ...(brand.signet as Record<string, unknown>) }
    : null;
  if (brand && (logos || signet)) {
    const assetIdOf = (picture: unknown) => {
      if (!picture || typeof picture !== "object") return null;
      const { sourceKind, assetId } = picture as { sourceKind?: unknown; assetId?: unknown };
      return sourceKind === "asset" && typeof assetId === "number" && Number.isInteger(assetId) ? assetId : null;
    };
    // Every picture in one statement -- and often one row, since light and dark tend to share a picture.
    const assets = await getMediaAssetsByIds(
      siteId,
      [
        ...(logos ? (["light", "dark"] as const).flatMap((mode) => assetIdOf(logos[mode]) ?? []) : []),
        ...[assetIdOf(signet)].flatMap((id) => id ?? []),
      ],
    );
    const addressOf = (asset: { id: number; deliveryRevision: number }) =>
      `/api/site/media/${asset.id}/content?r=${asset.deliveryRevision}`;
    if (logos) {
      for (const mode of ["light", "dark"] as const) {
        const logo = logos[mode];
        const assetId = assetIdOf(logo);
        if (assetId == null) continue;
        const asset = assets.get(assetId);
        if (!asset) continue;
        logos[mode] = { ...(logo as Record<string, unknown>), url: addressOf(asset) };
        if (!brand.logoAlt && asset.altText) {
          brand.logoAlt = asset.altText;
        }
      }
      brand.logo = logos;
    }
    const signetAssetId = assetIdOf(signet);
    const signetAsset = signetAssetId == null ? null : assets.get(signetAssetId);
    if (signet && signetAsset) {
      brand.signet = {
        ...signet,
        url: addressOf(signetAsset),
        contentType: signetAsset.contentType,
        ...(signetAsset.width != null && signetAsset.height != null
          ? { width: signetAsset.width, height: signetAsset.height }
          : {}),
      };
    }
  }

  return {
    ...config,
    theme: brand ? { ...theme, brand } : theme,
  };
}
