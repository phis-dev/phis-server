import type { Pool, PoolClient } from "pg";

import type { PhisAddonSettingView } from "@phis/contracts/addon";

import type { PhisAddonSettingDescriptor } from "../lib/addons/contract.ts";
import { PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED } from "../lib/constants/server-addons.ts";
import { listPhisAddonMissingSettings, resolvePhisAddonConfigurationStatus } from "./server-addon-sites.mts";

/**
 * What an operator configured for one Add-on on one Site.
 *
 * `site_server_addons.configuration_json` has been declared since the first migration and read by
 * nobody. It is the right home: one row per (Site, Add-on) already exists to say whether the Add-on
 * runs there, and what it runs with belongs beside that rather than in a table of its own.
 *
 * The queryable is passed in rather than reached for, because both `phis-cli` and the serving process
 * read these -- one before an instance is up, the other during a request.
 */

type Queryable = Pick<Pool | PoolClient, "query">;

export async function readPhisAddonSettings(
  db: Queryable,
  addonId: string,
  siteId: number,
): Promise<Record<string, unknown>> {
  const { rows } = await db.query<{ configuration_json: Record<string, unknown> | null }>(
    `SELECT configuration_json
       FROM phis.site_server_addons
      WHERE addon_id = $1 AND site_id = $2
      LIMIT 1`,
    [addonId, siteId],
  );
  return rows[0]?.configuration_json ?? {};
}

/**
 * Writes one setting, or removes it when the value is null.
 *
 * Removing rather than storing null is what makes "unset" mean the declared default: a stored null and
 * an absent key would otherwise be two ways to say nothing, and only one of them would fall back.
 */
export async function writePhisAddonSetting(
  db: Queryable,
  input: {
    addonId: string;
    siteId: number;
    name: string;
    value: string | number | boolean | null;
    /** Everything the Add-on declares, so the row's readiness can be re-derived after the write. */
    declared?: ReadonlyArray<PhisAddonSettingDescriptor>;
  },
) {
  const { rowCount } = await db.query(
    input.value === null
      ? `UPDATE phis.site_server_addons
            SET configuration_json = configuration_json - $3, updated_at = NOW()
          WHERE addon_id = $1 AND site_id = $2`
      : `UPDATE phis.site_server_addons
            SET configuration_json = configuration_json || jsonb_build_object($3::text, $4::jsonb),
                updated_at = NOW()
          WHERE addon_id = $1 AND site_id = $2`,
    input.value === null
      ? [input.addonId, input.siteId, input.name]
      : [input.addonId, input.siteId, input.name, JSON.stringify(input.value)],
  );
  if ((rowCount ?? 0) === 0) {
    return false;
  }
  if (input.declared) {
    // Re-derived from what is stored now rather than adjusted by hand: clearing a setting can take a
    // Site back out of readiness, and a status that only ever moves one way is one that lies.
    const stored = await readPhisAddonSettings(db, input.addonId, input.siteId);
    await db.query(
      `UPDATE phis.site_server_addons SET configuration_status = $3, updated_at = NOW()
        WHERE addon_id = $1 AND site_id = $2`,
      [
        input.addonId,
        input.siteId,
        resolvePhisAddonConfigurationStatus(input.declared, stored),
      ],
    );
  }
  return true;
}

export type PhisAddonConfigurationState = {
  siteId: number;
  /** The status stored. */
  stored: string;
  /** What the declared settings amount to now. */
  current: string;
  /** The declared settings that are `required` and have neither a stored value nor a default. */
  missing: string[];
};

/**
 * What every Site that asked for the Add-on has stored, beside what `declared` makes of its settings.
 *
 * A read; `refreshPhisAddonConfigurationStatuses` writes. `phis addon check` and the preview at upgrade
 * use this to say what a release would do before it is reconciled.
 */
export async function readPhisAddonConfigurationStates(
  db: Queryable,
  input: { addonId: string; declared: ReadonlyArray<PhisAddonSettingDescriptor> },
): Promise<PhisAddonConfigurationState[]> {
  const { rows } = await db.query<{
    site_id: number;
    configuration_status: string;
    configuration_json: Record<string, unknown> | null;
  }>(
    `SELECT site_id, configuration_status, configuration_json
       FROM phis.site_server_addons
      WHERE addon_id = $1 AND (flags & $2) <> 0
      ORDER BY site_id`,
    [input.addonId, PHI_SITE_SERVER_ADDON_FLAG_REQUESTED_ENABLED],
  );
  return rows.map((row) => {
    const stored = row.configuration_json ?? {};
    return {
      siteId: row.site_id,
      stored: row.configuration_status,
      current: resolvePhisAddonConfigurationStatus(input.declared, stored),
      missing: listPhisAddonMissingSettings(input.declared, stored),
    };
  });
}

/**
 * Re-derives the configuration status of every Site that asked for the Add-on, against `declared`.
 *
 * A release can declare a setting its predecessor did not. The stored status was derived against the
 * old declaration, so it keeps saying "ready" until something else writes it -- and the next write
 * (a `phis addon config`) then flips the Site to "missing" with no warning, which switches the Add-on's
 * Module off. Reconcile calls this with the new manifest so the status is current the moment the new
 * release is registered. Only Sites whose status changed are returned.
 */
export async function refreshPhisAddonConfigurationStatuses(
  db: Queryable,
  input: { addonId: string; declared: ReadonlyArray<PhisAddonSettingDescriptor> },
): Promise<Array<PhisAddonConfigurationState>> {
  const changed = (await readPhisAddonConfigurationStates(db, input)).filter(
    (state) => state.current !== state.stored,
  );
  for (const state of changed) {
    await db.query(
      `UPDATE phis.site_server_addons SET configuration_status = $3, updated_at = NOW()
        WHERE addon_id = $1 AND site_id = $2`,
      [input.addonId, state.siteId, state.current],
    );
  }
  return changed;
}

/**
 * Whether a value an operator typed fits what the Add-on declared.
 *
 * Checked before anything is stored, so a mistyped commission rate is refused at the moment it is
 * entered rather than silently read back as a fallback three weeks later.
 */
export function parsePhisAddonSettingValue(
  descriptor: PhisAddonSettingDescriptor,
  raw: string,
): { value: string | number | boolean } | { error: string } {
  switch (descriptor.type) {
    case "text":
      return { value: raw };
    case "integer": {
      const trimmed = raw.trim();
      const value = Number.parseInt(trimmed, 10);
      return Number.isSafeInteger(value) && String(value) === trimmed
        ? { value }
        : { error: `"${raw}" is not an integer.` };
    }
    case "boolean": {
      const normalized = raw.trim().toLowerCase();
      if (["true", "1", "yes", "on"].includes(normalized)) return { value: true };
      if (["false", "0", "no", "off"].includes(normalized)) return { value: false };
      return { error: `"${raw}" is not true or false.` };
    }
  }
}

type SettingValue = string | number | boolean | null;

/** Whether a value is of a setting's declared type. */
export function fitsPhisAddonSettingType(type: PhisAddonSettingDescriptor["type"], value: unknown) {
  switch (type) {
    case "text": return typeof value === "string";
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean": return typeof value === "boolean";
  }
}

/**
 * What an operator or a Manager reads of an Add-on's settings (`PhisAddonSettingView`): `value` the stored
 * value of the declared type, else the default, else null -- a stored value of another type reads as
 * unset, as `settings:v1` does; `required` the descriptor's. The settings route and `phis addon config`
 * answer with these, so the two read alike.
 */
export function buildPhisAddonSettingViews(
  declared: readonly PhisAddonSettingDescriptor[],
  stored: Record<string, unknown>,
): PhisAddonSettingView[] {
  return declared.map((descriptor) => {
    const held = stored[descriptor.name];
    const value = held !== undefined && held !== null && fitsPhisAddonSettingType(descriptor.type, held)
      ? held as SettingValue
      : undefined;
    return {
      name: descriptor.name,
      type: descriptor.type,
      description: descriptor.description ?? null,
      default: descriptor.default ?? null,
      value: value ?? descriptor.default ?? null,
      required: descriptor.required === true,
    };
  });
}
