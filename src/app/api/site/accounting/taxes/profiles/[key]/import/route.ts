import { NextRequest, NextResponse } from "next/server";

import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { importPhisTaxPreset } from "@/lib/taxes/rate-table";
import { phisTaxActorOf, phisTaxErrorResponse } from "@/lib/taxes/routes";
import { readPhisTaxRatePreset } from "@/lib/taxes/runtime";
import { PhisTaxError, requirePhisTaxDate } from "@/lib/taxes/validation";

export const dynamic = "force-dynamic";

/**
 * Imports a source's preset into a rates profile, the acting person's act (Admin and Accountant):
 * `{ source, preset, from: string | null, sourced: boolean }` -- `from` replaces the rows' own dates,
 * `sourced` marks them to follow the rate sources. Every row is a change proposed and confirmed by the
 * person, all or none. Answers `201` with `{ preset: { source, key, asOf }, rows }` (the opened row ids);
 * `409` where a row would overlap one of the table or tax without a registration.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const { key } = await params;
    const body = await readRequestBody(request);
    if (typeof body.source !== "string" || typeof body.preset !== "string" || typeof body.sourced !== "boolean" || (body.from !== null && typeof body.from !== "string")) {
      throw new PhisTaxError("invalid_input", "Send { source, preset, from, sourced }; from may be null.");
    }
    const from = body.from === null ? null : requirePhisTaxDate(body.from, "from");
    const { sourceKey, preset } = await readPhisTaxRatePreset({ siteId: context.site.id, siteKey: context.site.key }, body.source, body.preset);
    const imported = await importPhisTaxPreset(getPool(), context.site.id, key, preset, { sourceKey, from, sourced: body.sourced, actor: phisTaxActorOf(context) });
    return NextResponse.json(imported, { status: 201 });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
