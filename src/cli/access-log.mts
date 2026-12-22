import type { Pool } from "pg";

import type { PhisAddonManifestV1 } from "@phis/contracts/addon";

import {
  grantPhisAddonAccessLog,
  listPhisAddonAccessLogGrants,
  revokePhisAddonAccessLog,
} from "../db/access-log-grants.mts";
import { describePhisAddonAccessLogAccess, isPhisAccessLogReader, readPhisAccessLogAsked, readPhisAccessLogGrantFields } from "../lib/addons/access-log-access.ts";
import { phisAccessFieldBitsOf, phisAccessFieldsOf } from "../lib/constants/access-log.ts";
import type { FlagMap as Flags } from "./argv.mts";

/**
 * `phis addon access-log`: the Site's grants of `access-log:v1` (SERVER_ADDONS.md, access-log:v1), the operator
 * standing in for the Site's admin.
 *
 * Without a switch it lists, per Add-on requiring `access-log:v1`, the optional fields its manifest asks for,
 * what is granted on the Site, what of that counts and what awaits a grant. `--grant` grants what the manifest
 * asks for, or the part of it `--fields` names (`--fields ""` grants the classes only); `--revoke` withdraws the
 * grant. Recording itself is the Site's access Module, not a switch here.
 */
export async function runPhisAddonAccessLogCommand(pool: Pool, input: {
  site: { id: number; key: string };
  addons: readonly { addonId: string; manifest: PhisAddonManifestV1 }[];
  flags: Flags;
}): Promise<{ data: unknown; lines: string[] }> {
  const { site, flags } = input;
  const addonFlag = typeof flags.get("addon") === "string" ? String(flags.get("addon")).trim() : "";
  const grant = flags.get("grant") === true;
  const revoke = flags.get("revoke") === true;
  if (grant && revoke) throw new Error("Use either --grant or --revoke.");
  const readers = input.addons.filter((entry) => isPhisAccessLogReader(entry.manifest));

  if (grant || revoke) {
    if (!addonFlag) throw new Error("Missing --addon.");
    if (revoke) {
      const changed = await revokePhisAddonAccessLog(pool, { siteId: site.id, addonId: addonFlag });
      return {
        data: { site: site.key, addonId: addonFlag, revoked: changed },
        lines: [changed
          ? `Withdrew the access-log grant of ${addonFlag} at ${site.key}.`
          : `No change: ${addonFlag} held no access-log grant at ${site.key}.`],
      };
    }
    const entry = readers.find((candidate) => candidate.addonId === addonFlag);
    if (!entry) throw new Error(`${addonFlag} is not installed on this server or does not require access-log:v1.`);
    const asked = readPhisAccessLogAsked(entry.manifest);
    const fieldsFlag = flags.get("fields");
    const chosen = readPhisAccessLogGrantFields(
      asked,
      typeof fieldsFlag === "string" ? fieldsFlag.split(",").map((field) => field.trim()).filter(Boolean) : asked,
    );
    if ("error" in chosen) throw new Error(`${addonFlag}: ${chosen.error}`);
    const { rows } = await pool.query(`SELECT 1 FROM phis.server_addons WHERE addon_id = $1`, [addonFlag]);
    if (rows.length === 0) throw new Error(`${addonFlag} is not in the Add-on registry yet; run phis addon reconcile first.`);
    const bits = phisAccessFieldBitsOf(chosen.fields);
    const changed = await grantPhisAddonAccessLog(pool, { siteId: site.id, addonId: addonFlag, fields: bits, grantedByUserId: null });
    const granted = phisAccessFieldsOf(bits);
    const named = granted.length > 0 ? `the classes and ${granted.join(", ")}` : "the classes only";
    return {
      data: { site: site.key, addonId: addonFlag, granted, changed },
      lines: [changed
        ? `Granted ${addonFlag} access records with ${named} at ${site.key}.`
        : `No change: ${addonFlag} already held access records with ${named} at ${site.key}.`],
    };
  }

  const listed = addonFlag ? readers.filter((entry) => entry.addonId === addonFlag) : readers;
  if (addonFlag && listed.length === 0) {
    throw new Error(`${addonFlag} is not installed on this server or does not require access-log:v1.`);
  }
  const rows = describePhisAddonAccessLogAccess(listed, await listPhisAddonAccessLogGrants(pool, site.id));
  const lines = rows.length === 0
    ? [`No installed Add-on requires access-log:v1.`]
    : rows.map((row) => `${row.addonId}  asks=${row.fields.join(",") || "-"}  grant=${row.holdsGrant ? "yes" : "no"}`
      + `  granted=${row.granted.join(",") || "-"}  effective=${row.effective.join(",") || "-"}`
      + (row.awaiting.length > 0 ? `  awaiting=${row.awaiting.join(",")}` : "")
      + (row.grantedAt ? `  since ${row.grantedAt} by ${row.grantedByUserId == null ? "the operator" : `user ${row.grantedByUserId}`}` : ""));
  return { data: { site: site.key, addons: rows }, lines };
}
