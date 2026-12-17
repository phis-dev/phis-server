import { NextRequest, NextResponse } from "next/server";

import { grantPhisAddonAccessLog, revokePhisAddonAccessLog } from "@/db/access-log-grants.mts";
import { getPool } from "@/lib/db";
import { readPhisAccessLogGrantFields } from "@/lib/addons/access-log-access";
import { phisAccessFieldBitsOf } from "@/lib/constants/access-log";
import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { readSitePhisAccessLogAccess } from "@/lib/site-access-log";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ addonId: string }> };

/** A foreign key refusing the grant: the Add-on is installed and not yet in the registry. */
function isMissingRegistryRow(error: unknown) {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23503";
}

/**
 * Grants an Add-on the access records of this Site (`access-log:v1`): `{ fields }`, a list (possibly empty: the
 * classes only) of what its manifest asks beyond the classes in `accessLog.fields`, which becomes the whole
 * grant. Answers the Add-on's row as `GET /api/site/admin/access-log-grants` lists it. `404` for an Add-on that
 * is not installed or does not require `access-log:v1`, `400` for fields it does not ask, `409` for one not yet
 * reconciled into the registry. The id is one percent-encoded path segment. Site Admin only; the grant names
 * who gave it. The first grant, with the access Module active, starts recording.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const { addonId } = await params;
  const [row] = await readSitePhisAccessLogAccess(context.site.id, addonId);
  if (!row) {
    return NextResponse.json({ error: "No installed Add-on of this id reads access records (access-log:v1)." }, { status: 404 });
  }
  const chosen = readPhisAccessLogGrantFields(row.fields, (await readRequestBody(request)).fields);
  if ("error" in chosen) {
    return NextResponse.json({ error: chosen.error }, { status: 400 });
  }
  try {
    await grantPhisAddonAccessLog(getPool(), {
      siteId: context.site.id,
      addonId,
      fields: phisAccessFieldBitsOf(chosen.fields),
      grantedByUserId: context.session.userId,
    });
  } catch (grantError) {
    if (isMissingRegistryRow(grantError)) {
      return NextResponse.json({ error: "The Add-on is not in the registry yet; the operator reconciles it first." }, { status: 409 });
    }
    throw grantError;
  }
  const [granted] = await readSitePhisAccessLogAccess(context.site.id, addonId);
  return NextResponse.json(granted);
}

/**
 * Withdraws an Add-on's access records on this Site, installed or not: `{ revoked }`, false where there was no
 * grant. Site Admin only. With no grant left, the Site stops recording.
 */
export async function DELETE(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const { addonId } = await params;
  const revoked = await revokePhisAddonAccessLog(getPool(), { siteId: context.site.id, addonId });
  return NextResponse.json({ revoked });
}
