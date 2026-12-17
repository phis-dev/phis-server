import { NextResponse } from "next/server";

import {
  PHI_ACCESS_BATCH_MAX_RECORDS,
  PHI_ACCESS_FUTURE_SKEW_MS,
  PHI_ACCESS_PAST_WINDOW_MS,
  PhisAccessFieldBit,
  PhisAccessRecordFlag,
  type PhiAccessBatchResult,
} from "@phis/contracts/access-log";

import {
  hasPhisAccessBatch,
  ingestPhisAccessBatch,
  isPhisAccessRecording,
  readPhisAccessVisitorSalts,
  ensurePhisAccessSiteSource,
} from "@/db/access-records";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { getPhisAccessBurstTracker } from "@/lib/access-records/burst";
import { normalizePhiAccessRecord, readAccessBurstAddressKey, readAccessIpPrefix, type PhisAccessNormalized } from "@/lib/access-records/normalize";
import { getPool } from "@/lib/db";
import { requireJsonObjectBody } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { checkRateLimit } from "@/lib/rate-limit";
import { requireSiteFromRequest } from "@/lib/site-context";
import { loadPhisAccessSiteState } from "@/lib/site-access-log";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ORIGIN = /^[A-Za-z0-9._-]{1,64}$/u;
/** Batches a Site may post per minute across its instances: far above a 5 s interval, a stop to a loop. */
const BATCHES_PER_MINUTE = 120;

function result(status: PhiAccessBatchResult["status"], accepted: number, rejected: number, foreign: number) {
  return NextResponse.json({ status, accepted, rejected, foreign } satisfies PhiAccessBatchResult);
}

/**
 * The Site's page requests, posted from its buffer (`PhiAccessBatch`, `@phis/contracts/access-log`):
 * `{ batchId, origin, dropped, records[] }` with at most `PHI_ACCESS_BATCH_MAX_RECORDS` records.
 *
 * Answers 200 `{ status, accepted, rejected, foreign }`: `accepted` (stored), `duplicate` (the `batchId` was
 * stored before; nothing changed) or `disabled` (recording is off for the Site: the Module is not active or
 * no Add-on holds a grant; the Site drops the batch). `rejected` counts records that were malformed or whose
 * `ts` lay outside now minus 15 minutes to now plus a minute, `foreign` those of another host. 400 for a
 * body that is no batch or carries more records than a batch may, 429 with `Retry-After` above the Site's
 * rate. Core normalizes and classifies every record, marks bursts per address and per prefix, and never
 * stores or returns the address. Site key only.
 */
export async function POST(request: Request) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) return guardError;
  const site = await requireSiteFromRequest(request);
  if (!site) return NextResponse.json({ error: "Site not found." }, { status: 404 });

  const state = await loadPhisAccessSiteState(site.id);
  if (!state) return NextResponse.json({ error: "Site not found." }, { status: 404 });
  if (!isPhisAccessRecording(state)) return result("disabled", 0, 0, 0);

  const retryAfter = await checkRateLimit(`access-records:${site.id}`, BATCHES_PER_MINUTE, 60_000);
  if (retryAfter !== null) {
    return NextResponse.json({ error: "Too many batches." }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
  }

  const parsed = await requireJsonObjectBody(request);
  if (!parsed.ok) return parsed.response;
  const { batchId, origin, dropped, records } = parsed.body;
  if (typeof batchId !== "string" || !UUID.test(batchId)) {
    return NextResponse.json({ error: "batchId must be a UUID." }, { status: 400 });
  }
  if (typeof origin !== "string" || !ORIGIN.test(origin)) {
    return NextResponse.json({ error: "origin must be 1 to 64 characters of letters, digits, dot, dash and underscore." }, { status: 400 });
  }
  if (typeof dropped !== "number" || !Number.isInteger(dropped) || dropped < 0 || dropped > 1_000_000_000) {
    return NextResponse.json({ error: "dropped must be a non-negative integer." }, { status: 400 });
  }
  if (!Array.isArray(records)) {
    return NextResponse.json({ error: "records must be an array." }, { status: 400 });
  }
  if (records.length > PHI_ACCESS_BATCH_MAX_RECORDS) {
    return NextResponse.json(
      { error: `A batch carries at most ${PHI_ACCESS_BATCH_MAX_RECORDS} records.` },
      { status: 400 },
    );
  }

  /*
   * A batch the Site sends again is answered before anything is read or counted: the burst count is
   * memory in this process, and counting a repeat would put the same requests in it twice. Two sends of one
   * batch racing each other can still both pass here; the ingest below stores only one of them.
   */
  const sourceId = state.sourceId ?? await ensurePhisAccessSiteSource(getPool(), site.id);
  if (await hasPhisAccessBatch(getPool(), sourceId, batchId)) return result("duplicate", 0, 0, 0);

  const now = Date.now();
  // The salts of the days the records cover; only read where a grant asks for the visitor key.
  const salts = (state.grantFields & PhisAccessFieldBit.visitorKey) !== 0
    ? await readPhisAccessVisitorSalts(getPool(), [
      new Date(now).toISOString().slice(0, 10),
      new Date(now - PHI_ACCESS_PAST_WINDOW_MS).toISOString().slice(0, 10),
      new Date(now + PHI_ACCESS_FUTURE_SKEW_MS).toISOString().slice(0, 10),
    ])
    : new Map<string, Buffer>();
  const context = {
    siteHostname: state.hostname,
    siteId: site.id,
    storeFields: state.grantFields,
    saltFor: (day: string) => salts.get(day) ?? null,
  };
  const window = { pastMs: PHI_ACCESS_PAST_WINDOW_MS, futureMs: PHI_ACCESS_FUTURE_SKEW_MS };

  const kept: PhisAccessNormalized[] = [];
  let rejected = 0;
  let foreign = 0;
  const tracker = getPhisAccessBurstTracker();
  for (const raw of records) {
    const normalized = normalizePhiAccessRecord(raw, now, window, context);
    if (!normalized.ok) {
      if (normalized.reason === "foreign") foreign += 1;
      else rejected += 1;
      continue;
    }
    const { record } = normalized;
    if (record.address) {
      // The prefix is computed for the count even where it is not stored. Each record counts in the minute it
      // was made (`record.ts`), not the one its batch arrived in.
      const prefix = readAccessIpPrefix(record.address);
      const byAddress = tracker.note({
        siteId: site.id, kind: "address", key: readAccessBurstAddressKey(record.address),
        perMinute: state.settings.burstAddressPerMinute, at: record.ts, now,
      });
      const byPrefix = prefix
        ? tracker.note({ siteId: site.id, kind: "prefix", key: prefix, perMinute: state.settings.burstPrefixPerMinute, at: record.ts, now })
        : null;
      if (byAddress.burst || byPrefix?.burst) record.flags |= PhisAccessRecordFlag.Burst;
      // The prefix goes into the log only where it would be stored for this record: a grant asked for it and
      // the client did not send Global Privacy Control. Otherwise the log says how much, never whose.
      const logPrefix = record.ipPrefix !== null;
      for (const [kind, verdict] of [["address", byAddress], ["prefix", byPrefix]] as const) {
        if (verdict?.log) {
          logRuntimeEvent("warn", "access.burst", {
            siteKey: site.key,
            meta: { kind, ...(logPrefix ? { prefix } : {}), window: verdict.log.window, count: verdict.log.count },
          });
        }
      }
    }
    kept.push(record);
  }

  const outcome = await ingestPhisAccessBatch({
    siteId: site.id, sourceId, batchId, origin, dropped, rejected, foreign, records: kept,
  });
  return outcome === "duplicate" ? result("duplicate", 0, 0, 0) : result("accepted", kept.length, rejected, foreign);
}
