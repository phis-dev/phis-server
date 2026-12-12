import { NextRequest, NextResponse } from "next/server";

import { endPhisSiteAddressSharesOfAddon } from "@/db/site-users";
import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ addonId: string }> };

/**
 * Ends every address share an Add-on holds on this Site (`users:v1` `shareAddress`), installed or not:
 * `{ ended }`, how many ended. The Add-on shares again when its next record needs the address. The id is one
 * percent-encoded path segment. Site Admin only.
 */
export async function DELETE(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const { addonId } = await params;
  const ended = await endPhisSiteAddressSharesOfAddon(context.site.id, addonId);
  return NextResponse.json({ ended });
}
