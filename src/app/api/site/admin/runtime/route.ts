import { NextRequest, NextResponse } from "next/server";

import { requireSiteMaintainerApiContext } from "@/lib/guards/site-admin-api";
import { PHIS_RUNTIME_INSTANCE_ID_MAX, readPhisRuntimeSnapshot } from "@/lib/runtime-metrics";

export const dynamic = "force-dynamic";

/**
 * `GET /api/site/admin/runtime?siteInstance=` -- the runtime card's figures: this Core's version and
 * instance, and the resident memory of the named Site process and of this Core instance over the last six
 * hours, oldest first (`phis.runtime_metric_samples`).
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteMaintainerApiContext(request);
  if (error) {
    return error;
  }

  const siteInstanceId = new URL(request.url).searchParams.get("siteInstance")?.trim() ?? "";
  if (!siteInstanceId || siteInstanceId.length > PHIS_RUNTIME_INSTANCE_ID_MAX) {
    return NextResponse.json({ error: "siteInstance must name a Site instance." }, { status: 400 });
  }

  try {
    return NextResponse.json(await readPhisRuntimeSnapshot({ siteId: context.site.id, siteInstanceId }));
  } catch (caughtError) {
    return NextResponse.json(
      { error: caughtError instanceof Error ? caughtError.message : "Failed to read the runtime." },
      { status: 500 },
    );
  }
}
