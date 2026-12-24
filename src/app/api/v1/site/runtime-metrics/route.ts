import { NextRequest, NextResponse } from "next/server";

import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { raisePhiSiteMemoryKilledNotices, type PhiSiteMemoryKill } from "@/lib/notices/core-conditions";
import { PHIS_SITE_INSTANCE_ID_PATTERN, recordPhisSiteMemorySample } from "@/lib/runtime-metrics";

const MEMORY_KILLS_MAX = 50;
const MEMORY_KILL_HOST_PATTERN = /^[A-Za-z0-9._-]{1,253}$/u;
const MEMORY_KILL_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;

/** `memoryKills` as the Site sends it, or null where anything about it is off: no entry is skipped silently. */
function readMemoryKills(value: unknown): PhiSiteMemoryKill[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MEMORY_KILLS_MAX) return null;
  const kills: PhiSiteMemoryKill[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
    const { unit, host, at, ...rest } = entry as Record<string, unknown>;
    if (
      Object.keys(rest).length > 0
      || typeof unit !== "string" || !(unit === "build" || PHIS_SITE_INSTANCE_ID_PATTERN.test(unit))
      || typeof host !== "string" || !MEMORY_KILL_HOST_PATTERN.test(host)
      || typeof at !== "string" || !MEMORY_KILL_TIME_PATTERN.test(at) || Number.isNaN(Date.parse(at))
    ) {
      return null;
    }
    kills.push({ unit, host, at });
  }
  return kills;
}

/**
 * `POST /api/v1/site/runtime-metrics` `{ instanceId, rssBytes, memoryKills? }` -- a Site process reporting its resident
 * memory, which Core keeps against the five-minute boundary the report arrives in (`phis.runtime_metric_samples`).
 *
 * Asked by the Site every five minutes with its own key. `instanceId` names the process among the Site's
 * instances (`single`, or the number in `PHIS_SITE_INSTANCE`), and a second report for the same boundary is ignored.
 *
 * `memoryKills` (at most 50 `{ unit, host, at }`) are the units of the Site ended for lack of memory since the
 * last report; each is logged and raises the notice `site-memory-killed`.
 */
export async function POST(request: NextRequest) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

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

  const memoryKills = readMemoryKills(record?.memoryKills);
  if (!memoryKills) {
    return NextResponse.json({ error: "memoryKills must be at most 50 of { unit, host, at }." }, { status: 400 });
  }

  await recordPhisSiteMemorySample({ siteId: site.id, instanceId, rssBytes });
  await raisePhiSiteMemoryKilledNotices(site, memoryKills);
  return NextResponse.json({ ok: true });
}
