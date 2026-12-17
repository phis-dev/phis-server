import { NextRequest, NextResponse } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { PHIS_SITE_INSTANCE_ID_PATTERN, recordPhisSiteMemorySample } from "@/lib/runtime-metrics";
import { requireSiteFromRequest } from "@/lib/site-context";

/**
 * `POST /api/v1/site/runtime-metrics` `{ instanceId, rssBytes }` -- a Site process reporting its resident
 * memory, which Core keeps against the five-minute boundary the report arrives in (`phis.runtime_metric_samples`).
 *
 * Asked by the Site every five minutes with its own key. `instanceId` names the process among the Site's
 * instances (`single`, or the number in `PHIS_SITE_INSTANCE`), and a second report for the same boundary is ignored.
 */
export async function POST(request: NextRequest) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) return guardError;

  const site = await requireSiteFromRequest(request);
  if (!site) return NextResponse.json({ error: "Site not found." }, { status: 404 });

  const body: unknown = await request.json().catch(() => null);
  const record = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  const instanceId = typeof record?.instanceId === "string" ? record.instanceId.trim() : "";
  const rssBytes = record?.rssBytes;
  if (!PHIS_SITE_INSTANCE_ID_PATTERN.test(instanceId)) {
    return NextResponse.json({ error: "instanceId must be `single` or an instance number." }, { status: 400 });
  }
  if (typeof rssBytes !== "number" || !Number.isSafeInteger(rssBytes) || rssBytes <= 0) {
    return NextResponse.json({ error: "rssBytes must be a positive whole number of bytes." }, { status: 400 });
  }

  await recordPhisSiteMemorySample({ siteId: site.id, instanceId, rssBytes });
  return NextResponse.json({ ok: true });
}
