import { NextRequest, NextResponse } from "next/server";

import {
  PHIS_ACCESS_RETENTION_MAX_DAYS,
  PHI_ACCESS_SEND_INTERVAL_MAX_SECONDS,
  PHI_ACCESS_SEND_INTERVAL_MIN_SECONDS,
} from "@phis/contracts/access-log";

import {
  isPhisAccessRecording,
  listPhisAccessSources,
  writePhisAccessSettings,
  type PhisAccessSettingsPatch,
} from "@/db/access-records";
import { getPool } from "@/lib/db";
import { loadPhisAccessSiteState } from "@/lib/site-access-log";
import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";
import { readJsonObjectBody } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

const MAX_BURST_PER_MINUTE = 1_000_000;

async function readOverview(siteId: number) {
  const pool = getPool();
  const state = await loadPhisAccessSiteState(siteId);
  if (!state) return null;
  return {
    moduleActive: state.moduleActive,
    hasGrant: state.hasGrant,
    recording: isPhisAccessRecording(state),
    settings: state.settings,
    limits: {
      sendIntervalSeconds: { min: PHI_ACCESS_SEND_INTERVAL_MIN_SECONDS, max: PHI_ACCESS_SEND_INTERVAL_MAX_SECONDS },
      retentionDays: { min: 1, max: PHIS_ACCESS_RETENTION_MAX_DAYS },
      burstPerMinute: { min: 1, max: MAX_BURST_PER_MINUTE },
    },
    sources: await listPhisAccessSources(siteId, state, pool),
  };
}

/**
 * The access recording of this Site, for the access Module's Admin page: `{ moduleActive, hasGrant, recording,
 * settings, limits, sources }`. `recording` is `moduleActive && hasGrant`: whether the Site emits (resolved
 * Site config `accessRecording`). `settings`: `sendIntervalSeconds` (how long the Site buffers before it
 * posts), `retentionDays` (how long Core keeps records), `burstAddressPerMinute` and `burstPrefixPerMinute`
 * (the frequency above which a record is marked `Burst`; ten minutes count five times as much). `sources`: per
 * source `{ id, kind, origin, label, lastAt, oldestTs, lagging, dropped, accepted, rejected, foreign }` with
 * times as epoch milliseconds; `lagging` means nothing arrived for ten minutes or three send intervals while
 * recording, which a quiet Site shows as well. The grants are `GET /api/site/admin/access-log-grants`. Site
 * Admin only.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const overview = await readOverview(context.site.id);
  if (!overview) return NextResponse.json({ error: "Site not found." }, { status: 404 });
  return NextResponse.json(overview);
}

function readInteger(value: unknown, min: number, max: number) {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/**
 * Sets what the access Module's page edits: any of `{ sendIntervalSeconds (5 to 300), retentionDays (1 to 30),
 * burstAddressPerMinute, burstPrefixPerMinute (1 to 1000000) }`; keys not sent stay. Answers what `GET` answers.
 * `400` for an unknown key or a value out of range. Site Admin only. Whether the Site records is not set here: it
 * follows the Module and the grants.
 */
export async function PUT(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const body = await readJsonObjectBody(request);
  if (!body) return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  const known = ["sendIntervalSeconds", "retentionDays", "burstAddressPerMinute", "burstPrefixPerMinute"];
  const unknown = Object.keys(body).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    return NextResponse.json({ error: `${unknown.join(", ")} is not a setting; the settings are ${known.join(", ")}.` }, { status: 400 });
  }
  const patch: PhisAccessSettingsPatch = {};
  const ranges: Record<string, [number, number]> = {
    sendIntervalSeconds: [PHI_ACCESS_SEND_INTERVAL_MIN_SECONDS, PHI_ACCESS_SEND_INTERVAL_MAX_SECONDS],
    retentionDays: [1, PHIS_ACCESS_RETENTION_MAX_DAYS],
    burstAddressPerMinute: [1, MAX_BURST_PER_MINUTE],
    burstPrefixPerMinute: [1, MAX_BURST_PER_MINUTE],
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (body[key] === undefined) continue;
    const value = readInteger(body[key], min, max);
    if (value === null) {
      return NextResponse.json({ error: `${key} must be a whole number from ${min} to ${max}.` }, { status: 400 });
    }
    patch[key as keyof PhisAccessSettingsPatch] = value;
  }
  if (Object.keys(patch).length > 0) {
    await writePhisAccessSettings(getPool(), context.site.id, patch);
  }
  const overview = await readOverview(context.site.id);
  if (!overview) return NextResponse.json({ error: "Site not found." }, { status: 404 });
  return NextResponse.json(overview);
}
