import "server-only";

import { PHI_LOCAL_MEDIA_STORAGE_PROVIDER_ID } from "@phis/contracts/addon";

import { getPool, withTransaction } from "@/lib/db";
import { PhiMediaStorageProfileFlags } from "@/lib/constants/media";
import { ensureSiteMediaConfig, ensureSiteMediaSpace } from "@/db/media-spaces";
import { escapePhiLike } from "@/lib/helpers/sql-like";

/**
 * Which Storage Profile a Site's Spaces write to, as a Site administrator sets it.
 *
 * The Profiles themselves are the operator's: creating one names a bucket and a secret, which is why it
 * stays a CLI step (`phis storage add`). What is administered here is where the Site's Spaces point among
 * them, which ones may be pointed at, and which ones take new objects at all. Pointing a Space elsewhere
 * moves no bytes: what a Space already holds stays on the Profile it was written to.
 */
export type SiteMediaStorageProfileSummary = {
  id: number;
  key: string;
  providerId: string;
  /** The Site's Local Profile: what an unset default for new Spaces means. */
  local: boolean;
  /** `PhiMediaStorageProfileFlags.Disabled`: still delivered from, never written into. */
  disabled: boolean;
  /** How many Spaces write new uploads here, so disabling one says what it pauses. */
  spaces: number;
};

export type SiteMediaStorageSettings = {
  profiles: SiteMediaStorageProfileSummary[];
  siteSpaceProfileId: number;
  /** `null` is the Site's Local Profile, which every Space was born on before this was administered. */
  defaultUserProfileId: number | null;
  defaultGroupProfileId: number | null;
  /** Empty offers every Profile of the Site. */
  allowedProfileIds: number[];
};

export type SiteMediaStorageSettingsUpdate = {
  siteSpaceProfileId?: number;
  defaultUserProfileId?: number | null;
  defaultGroupProfileId?: number | null;
  allowedProfileIds?: number[];
  /** The whole set of disabled Profiles: every Profile named is disabled, every other one enabled. */
  disabledProfileIds?: number[];
};

export async function readSiteMediaStorageSettings(siteId: number): Promise<SiteMediaStorageSettings> {
  // Both made on first use, as everywhere else: the settings page must not fail because nobody uploaded.
  const [{ space }] = await Promise.all([ensureSiteMediaSpace(siteId), ensureSiteMediaConfig(siteId)]);
  const pool = getPool();
  const [profiles, config] = await Promise.all([
    pool.query<{ id: number; key: string; provider_id: string; flags: number; spaces: string }>(
      `SELECT p.id, p.key, p.provider_id, p.flags,
              (SELECT count(*) FROM phis.media_spaces s
                WHERE s.site_id = p.site_id AND s.default_storage_profile_id = p.id)::text AS spaces
         FROM phis.media_storage_profiles p
        WHERE p.site_id = $1 AND (p.flags & $2::int) = 0
        ORDER BY p.key`,
      // A CDN Profile is the operator's and holds no media, so it is neither listed nor offered here.
      [siteId, PhiMediaStorageProfileFlags.Cdn],
    ),
    pool.query<{
      default_user_storage_profile_id: number | null;
      default_group_storage_profile_id: number | null;
      allowed_storage_profile_ids: number[];
    }>(
      `SELECT default_user_storage_profile_id, default_group_storage_profile_id, allowed_storage_profile_ids
         FROM phis.site_media_config WHERE site_id = $1`,
      [siteId],
    ),
  ]);
  const row = config.rows[0];
  return {
    profiles: profiles.rows.map((profile) => ({
      id: profile.id,
      key: profile.key,
      providerId: profile.provider_id,
      local: profile.provider_id === PHI_LOCAL_MEDIA_STORAGE_PROVIDER_ID,
      disabled: (profile.flags & PhiMediaStorageProfileFlags.Disabled) !== 0,
      spaces: Number(profile.spaces),
    })),
    siteSpaceProfileId: space.defaultStorageProfileId,
    defaultUserProfileId: row?.default_user_storage_profile_id ?? null,
    defaultGroupProfileId: row?.default_group_storage_profile_id ?? null,
    allowedProfileIds: row?.allowed_storage_profile_ids ?? [],
  };
}

/**
 * Writes the settings in one transaction, after the caller has checked them against the Site's Profiles
 * (`checkSiteMediaStorageSettingsUpdate`). Only the Site Space is re-pointed; User and Group Spaces that
 * already exist keep their Profile, and the defaults decide only for the ones made from now on.
 */
export async function updateSiteMediaStorageSettings(siteId: number, update: SiteMediaStorageSettingsUpdate) {
  await ensureSiteMediaConfig(siteId);
  await ensureSiteMediaSpace(siteId);
  await withTransaction(async (client) => {
    if (update.siteSpaceProfileId !== undefined) {
      await client.query(
        `UPDATE phis.media_spaces SET default_storage_profile_id = $2, updated_at = NOW()
          WHERE site_id = $1 AND kind = 1`,
        [siteId, update.siteSpaceProfileId],
      );
    }
    const sets: string[] = [];
    const values: unknown[] = [siteId];
    for (const [column, value] of [
      ["default_user_storage_profile_id", update.defaultUserProfileId],
      ["default_group_storage_profile_id", update.defaultGroupProfileId],
      ["allowed_storage_profile_ids", update.allowedProfileIds],
    ] as const) {
      if (value === undefined) continue;
      values.push(value);
      sets.push(`${column} = $${values.length}${column === "allowed_storage_profile_ids" ? "::int[]" : ""}`);
    }
    if (sets.length > 0) {
      await client.query(
        `UPDATE phis.site_media_config SET ${sets.join(", ")}, updated_at = NOW() WHERE site_id = $1`,
        values,
      );
    }
    if (update.disabledProfileIds !== undefined) {
      await client.query(
        `UPDATE phis.media_storage_profiles
            SET flags = CASE WHEN id = ANY($2::int[]) THEN flags | $3::int ELSE flags & ~$3::int END,
                updated_at = NOW()
          WHERE site_id = $1 AND (flags & $4::int) = 0
            AND ((flags & $3::int) <> 0) IS DISTINCT FROM (id = ANY($2::int[]))`,
        [siteId, update.disabledProfileIds, PhiMediaStorageProfileFlags.Disabled, PhiMediaStorageProfileFlags.Cdn],
      );
    }
  });
  return readSiteMediaStorageSettings(siteId);
}

/**
 * Why an update cannot be written, one sentence per reason, or nothing when it can.
 *
 * Pure, so the rules are tested without a database: every id names a Profile of this Site; what a
 * Space points at is an allowed Profile (the list as it will be after this update); and a Space is not
 * newly pointed at a disabled Profile. Disabling the Profile a Space already writes to is allowed -- it
 * is what pausing uploads there means.
 */
export function checkSiteMediaStorageSettingsUpdate(
  current: SiteMediaStorageSettings,
  update: SiteMediaStorageSettingsUpdate,
): string[] {
  const issues: string[] = [];
  const known = new Set(current.profiles.map((profile) => profile.id));
  const allowed = update.allowedProfileIds ?? current.allowedProfileIds;
  const disabled = new Set(
    update.disabledProfileIds ?? current.profiles.filter((profile) => profile.disabled).map((profile) => profile.id),
  );
  for (const id of [...(update.allowedProfileIds ?? []), ...(update.disabledProfileIds ?? [])]) {
    if (!known.has(id)) issues.push(`Storage Profile #${id} does not belong to this Site.`);
  }
  const pointed: [string, number | null | undefined, boolean][] = [
    ["siteSpaceProfileId", update.siteSpaceProfileId ?? current.siteSpaceProfileId,
      update.siteSpaceProfileId !== undefined && update.siteSpaceProfileId !== current.siteSpaceProfileId],
    ["defaultUserProfileId", update.defaultUserProfileId === undefined ? current.defaultUserProfileId : update.defaultUserProfileId,
      update.defaultUserProfileId !== undefined && update.defaultUserProfileId !== current.defaultUserProfileId],
    ["defaultGroupProfileId", update.defaultGroupProfileId === undefined ? current.defaultGroupProfileId : update.defaultGroupProfileId,
      update.defaultGroupProfileId !== undefined && update.defaultGroupProfileId !== current.defaultGroupProfileId],
  ];
  for (const [field, id, changed] of pointed) {
    if (id == null) continue;
    if (!known.has(id)) {
      issues.push(`${field}: Storage Profile #${id} does not belong to this Site.`);
      continue;
    }
    if (allowed.length > 0 && !allowed.includes(id)) {
      issues.push(`${field}: Storage Profile #${id} is not among the allowed Profiles.`);
    }
    if (changed && disabled.has(id)) {
      issues.push(`${field}: Storage Profile #${id} is disabled and takes no new uploads.`);
    }
  }
  return [...new Set(issues)];
}

/**
 * The User and Group Spaces whose own Profile would fall outside an allowed list, as the addresses the
 * Space route takes (`user:<id>`, `group:<id>`), with the total. An empty list restricts nothing and
 * names none. The Site Space is not asked here: `checkSiteMediaStorageSettingsUpdate` covers it.
 */
export async function readSpacesOutsideAllowedStorageProfiles(
  siteId: number,
  allowedProfileIds: readonly number[],
  limit = 5,
): Promise<{ total: number; addresses: string[] }> {
  if (allowedProfileIds.length === 0) return { total: 0, addresses: [] };
  const { rows } = await getPool().query<{ address: string; total: string }>(
    `SELECT CASE WHEN kind = 2 THEN 'user:' || user_id ELSE 'group:' || group_id END AS address,
            count(*) OVER ()::text AS total
       FROM phis.media_spaces
      WHERE site_id = $1 AND kind IN (2, 3) AND NOT (default_storage_profile_id = ANY($2::int[]))
      ORDER BY kind, id
      LIMIT $3`,
    [siteId, [...allowedProfileIds], limit],
  );
  return { total: Number(rows[0]?.total ?? 0), addresses: rows.map((row) => row.address) };
}

/** The sentence for `readSpacesOutsideAllowedStorageProfiles`, or nothing when no Space is affected. */
export function describeSpacesOutsideAllowedStorageProfiles(found: { total: number; addresses: string[] }): string | null {
  if (found.total === 0) return null;
  const more = found.total - found.addresses.length;
  return `allowedProfileIds: ${found.total} User or Group Space(s) still write to a Profile not in this list ` +
    `(${found.addresses.join(", ")}${more > 0 ? `, and ${more} more` : ""}). Point them at an allowed Profile first.`;
}

/** One User or Group Space as the Admin storage table lists it. */
export type SiteMediaSpaceAdminRow = {
  id: number;
  kind: "user" | "group";
  /** Whose it is, as an administrator recognises them: a person's name, or a group's. */
  owner: string;
  /** A person's primary address; `null` for a group. */
  email: string | null;
  storageProfileId: number;
  /** The Space's own override; `null` inherits the Site default for its kind. */
  quotaBytes: number | null;
  usedBytes: number;
};

/**
 * The User or Group Spaces of a Site, a page at a time, for the Admin storage table.
 *
 * Only Spaces that exist: a person who never uploaded has no Space yet, and one is made on first use with
 * the Site's default Profile and quota, which is what the settings above the table already decide.
 */
export async function listSiteMediaSpacesForAdmin(
  siteId: number,
  kind: "user" | "group",
  page: { limit: number; offset: number; search?: string | null },
): Promise<{ rows: SiteMediaSpaceAdminRow[]; total: number }> {
  const search = page.search?.trim().toLowerCase() || null;
  const { rows } = await getPool().query<{
    id: number; owner: string | null; email: string | null; default_storage_profile_id: number;
    quota_bytes: string | null; used_bytes: string; total: string;
  }>(
    kind === "user"
      ? `SELECT s.id,
                COALESCE(NULLIF(p.display_name, ''), NULLIF(TRIM(CONCAT(p.first_name, ' ', p.last_name)), '')) AS owner,
                e.email_normalized AS email,
                s.default_storage_profile_id, s.quota_bytes::text, s.used_bytes::text,
                count(*) OVER ()::text AS total
           FROM phis.media_spaces s
           LEFT JOIN phis.user_profiles p ON p.user_id = s.user_id
           LEFT JOIN phis.user_emails e ON e.user_id = s.user_id AND (e.flags & 1) <> 0
          WHERE s.site_id = $1 AND s.kind = 2
            AND ($4::text IS NULL OR lower(CONCAT(p.display_name, ' ', p.first_name, ' ', p.last_name, ' ', e.email_normalized)) LIKE '%' || $4 || '%')
          ORDER BY owner NULLS LAST, s.id
          LIMIT $2 OFFSET $3`
      : `SELECT s.id, g.name AS owner, NULL::text AS email,
                s.default_storage_profile_id, s.quota_bytes::text, s.used_bytes::text,
                count(*) OVER ()::text AS total
           FROM phis.media_spaces s
           JOIN phis.site_groups g ON g.id = s.group_id
          WHERE s.site_id = $1 AND s.kind = 3
            AND ($4::text IS NULL OR lower(g.name) LIKE '%' || $4 || '%')
          ORDER BY g.name, s.id
          LIMIT $2 OFFSET $3`,
    [siteId, page.limit, page.offset, search === null ? null : escapePhiLike(search)],
  );
  return {
    total: Number(rows[0]?.total ?? 0),
    rows: rows.map((row) => ({
      id: row.id,
      kind,
      owner: row.owner ?? `#${row.id}`,
      email: row.email,
      storageProfileId: row.default_storage_profile_id,
      quotaBytes: row.quota_bytes == null ? null : Number(row.quota_bytes),
      usedBytes: Number(row.used_bytes),
    })),
  };
}

/**
 * Whether a User or Group Space may be pointed at a Profile, named by id or by key: the Profile, or why
 * not. Pure, and the one rule for every route that re-points such a Space.
 *
 * The Profile is one of the Site's media Profiles (`storage.profiles`, which never lists a CDN Profile)
 * and among the offered ones where the Site restricts them. Where the Space would change Profile -- a
 * `currentProfileId` of `null` is a Space not made yet -- it must also take new uploads, so a paused
 * Profile is refused; keeping the one a Space already writes to is not a change. Whether every serving
 * Instance holds the Provider is asked after this (`checkPhisStorageProviderReadiness`), for a change only.
 */
export function checkMediaSpaceStorageProfileChoice(
  storage: SiteMediaStorageSettings,
  requested: { id: number } | { key: string },
  currentProfileId: number | null,
): { profile: SiteMediaStorageProfileSummary; changes: boolean; issue: null } | { profile: null; changes: false; issue: string } {
  const named = "id" in requested ? `#${requested.id}` : `"${requested.key}"`;
  const profile = storage.profiles.find((candidate) => "id" in requested
    ? candidate.id === requested.id
    : candidate.key === requested.key);
  if (!profile) {
    return { profile: null, changes: false, issue: `Storage Profile ${named} is not a media Profile of this Site.` };
  }
  if (storage.allowedProfileIds.length > 0 && !storage.allowedProfileIds.includes(profile.id)) {
    return { profile: null, changes: false, issue: `Storage Profile ${named} is not among the offered Profiles.` };
  }
  const changes = profile.id !== currentProfileId;
  if (changes && profile.disabled) {
    return { profile: null, changes: false, issue: `Storage Profile ${named} is paused and takes no new uploads.` };
  }
  return { profile, changes, issue: null };
}

/**
 * Points one User or Group Space at another Profile. Only new uploads follow; what the Space holds stays
 * where it was written. The caller checks the Profile first (`checkMediaSpaceStorageProfileChoice`) and
 * the Instances.
 */
export async function setSiteMediaSpaceStorageProfile(siteId: number, spaceId: number, profileId: number) {
  const result = await getPool().query(
    `UPDATE phis.media_spaces SET default_storage_profile_id = $3, updated_at = NOW()
      WHERE site_id = $1 AND id = $2 AND kind IN (2, 3)`,
    [siteId, spaceId, profileId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * The keys of some of a Site's Profiles, by id: what an administrator reads a Profile by, for a list
 * that reports where each of its Spaces writes (the groups administration).
 */
export async function readMediaStorageProfileKeys(siteId: number, profileIds: readonly number[]) {
  const ids = [...new Set(profileIds)];
  if (ids.length === 0) return new Map<number, string>();
  const { rows } = await getPool().query<{ id: number; key: string }>(
    `SELECT id, key FROM phis.media_storage_profiles WHERE site_id = $1 AND id = ANY($2::int[])`,
    [siteId, ids],
  );
  return new Map(rows.map((row) => [row.id, row.key]));
}

/**
 * The directories every Local Storage Profile of every Site writes into (`config.rootDir`), once each: what a
 * Site's unit hides from the Site's process beside the configured media root (`phis site config systemd`).
 */
export async function listLocalMediaStorageRoots(): Promise<string[]> {
  const { rows } = await getPool().query<{ root: string }>(
    `SELECT DISTINCT btrim(config->>'rootDir') AS root FROM phis.media_storage_profiles
      WHERE provider_id = $1 AND coalesce(btrim(config->>'rootDir'), '') <> '' ORDER BY 1`,
    [PHI_LOCAL_MEDIA_STORAGE_PROVIDER_ID],
  );
  return rows.map((row) => row.root);
}
