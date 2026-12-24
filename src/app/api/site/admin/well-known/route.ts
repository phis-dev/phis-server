import { NextRequest, NextResponse } from "next/server";

import { listPhisSiteWellKnownFilesWithDb } from "@/db/site-well-known.mts";
import { getPool } from "@/lib/db";
import { requireSiteMaintainerApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

/** The Site's `.well-known` files, without their content. A Maintainer or Admin of the Site. */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteMaintainerApiContext(request);
  if (error) return error;

  return NextResponse.json({ files: await listPhisSiteWellKnownFilesWithDb(getPool(), context.site.id) });
}
