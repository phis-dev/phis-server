import { NextRequest, NextResponse } from "next/server";

import type { PhiLadderKey } from "@phis/contracts/access";
import type { PhisAddonSettingView, PhisAddonSettingsResponse } from "@phis/contracts/addon";

import { readPhisAddonSettings, writePhisAddonSetting } from "@/db/server-addon-settings.mts";
import { isPhiLadderManager } from "@/lib/addons/ladders";
import { getPhisAddonInstalledManifest } from "@/lib/addons/installed";
import { getPool } from "@/lib/db";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { requireJsonObjectBody } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ scope: string; name: string }> };
type SettingValue = string | number | boolean | null;

/**
 * What one installed Add-on lets its operator configure (the manifest's `settings`), for the Add-on's own
 * settings pages: `{ settings: [{ name, type, description, default, value, required }] }` -- `value` the stored
 * value, else the default, else null; `required` the descriptor's `required` (false where absent): such a setting without a
 * value keeps the Add-on from being ready. The path is the Add-on id split
 * at its slash (`@phis/shop`). For the Admin and the Manager of the Add-on's own ladder (its manifest `levels`);
 * an Add-on without a ladder is the Admin's alone. Nobody else is let in (`403`); `404` for an Add-on that is not installed.
 */
export async function GET(request: NextRequest, { params }: Params) {
  const found = await resolve(request, params);
  if (found.error) return found.error;
  const stored = await readPhisAddonSettings(getPool(), found.addonId, found.siteId);
  const settings: PhisAddonSettingView[] = found.declared.map((descriptor) => ({
    name: descriptor.name,
    type: descriptor.type,
    description: descriptor.description ?? null,
    default: descriptor.default ?? null,
    value: readStored(descriptor.type, stored[descriptor.name]) ?? descriptor.default ?? null,
    required: descriptor.required === true,
  }));
  return NextResponse.json({ settings } satisfies PhisAddonSettingsResponse);
}

/**
 * Saves settings: `{ <name>: string | number | boolean | null }`, one key per setting (what a Form relayed by the Site
 * sends), partial -- a name left out stays, `null` clears it so the declared default applies. Each value must be of the declared type (`text` a string, `integer`
 * a whole number, `boolean` a boolean); a name the Add-on does not declare or a wrong type is `400` and nothing is
 * written. The Add-on's readiness is derived again from what is stored. Answers the settings as GET does. Same
 * access as GET; `409` where the Add-on is not enabled on the Site (there is no row to configure).
 */
export async function PUT(request: NextRequest, { params }: Params) {
  const found = await resolve(request, params);
  if (found.error) return found.error;
  const parsed = await requireJsonObjectBody(request);
  if (!parsed.ok) return parsed.response;
  // One key per setting, as a Form relayed by the Site sends them.
  const values = parsed.body;
  const byName = new Map(found.declared.map((descriptor) => [descriptor.name, descriptor]));
  const writes: [string, SettingValue][] = [];
  for (const [name, value] of Object.entries(values as Record<string, unknown>)) {
    const descriptor = byName.get(name);
    if (!descriptor) return NextResponse.json({ error: `${found.addonId} declares no setting named "${name}".` }, { status: 400 });
    if (value !== null && !fits(descriptor.type, value)) {
      return NextResponse.json({ error: `${name} must be ${{ text: "a string", integer: "a whole number", boolean: "true or false" }[descriptor.type]}.` }, { status: 400 });
    }
    writes.push([name, value as SettingValue]);
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [name, value] of writes) {
      const written = await writePhisAddonSetting(client, {
        addonId: found.addonId, siteId: found.siteId, name, value, declared: found.declared,
      });
      if (!written) {
        await client.query("ROLLBACK");
        return NextResponse.json({ error: `${found.addonId} is not enabled on this Site.` }, { status: 409 });
      }
    }
    await client.query("COMMIT");
  } catch (failure) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw failure;
  } finally {
    client.release();
  }
  return GET(request, { params });
}

function fits(type: "text" | "integer" | "boolean", value: unknown) {
  switch (type) {
    case "text": return typeof value === "string";
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean": return typeof value === "boolean";
  }
}

/** A stored value of the declared type, else undefined (a value of another type reads as unset, as `settings:v1` does). */
function readStored(type: "text" | "integer" | "boolean", stored: unknown): SettingValue | undefined {
  return stored !== undefined && stored !== null && fits(type, stored) ? stored as SettingValue : undefined;
}

async function resolve(request: NextRequest, params: Params["params"]) {
  const guarded = await requireSiteAuthenticatedApiContext(request);
  if (guarded.error) return { error: guarded.error } as const;
  const { site, siteRole } = guarded.context;
  const { scope, name } = await params;
  const addonId = `${decodeURIComponent(scope)}/${decodeURIComponent(name)}`;
  const entry = getPhisAddonInstalledManifest()[addonId];
  if (!entry) return { error: NextResponse.json({ error: "Add-on not found." }, { status: 404 }) } as const;
  // The Admin is Manager on every ladder; an Add-on without a ladder has no claim anybody else could hold.
  const subject = { roleClaims: siteRole.roleClaims, levelClaims: siteRole.levelClaims };
  if (!isPhiLadderManager(subject, addonId as PhiLadderKey)) {
    return { error: NextResponse.json({ error: "Not permitted." }, { status: 403 }) } as const;
  }
  return { error: null, addonId, siteId: site.id, declared: entry.manifest.settings ?? [] } as const;
}
