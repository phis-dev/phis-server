import { NextRequest, NextResponse } from "next/server";
import {
  PHIS_SITE_ADDON_REQUEST_NOTE_MAX,
  type PhisSiteAddonRequestErrorCode,
  type PhisSiteAddonRequestListAnswer,
} from "@phis/contracts/addon";

import { readPhisAddonSiteStates } from "@/db/server-addon-sites.mts";
import {
  createPhisSiteAddonRequestWithDb,
  listPhisSiteAddonRequestsWithDb,
  PHIS_SITE_ADDON_REQUESTS_OPEN_MAX,
  PHIS_SITE_ADDON_REQUESTS_PER_DAY_MAX,
  withdrawPhisSiteAddonRequestWithDb,
} from "@/db/site-addon-requests.mts";
import { PHIS_ADDON_ID_PATTERN } from "@/lib/addons/schema-name";
import { notifyPhisOperatorsOfAddonRequest, viewPhisSiteAddonRequest } from "@/lib/addons/site-requests";
import { getPool, withTransaction } from "@/lib/db";
import { requireSiteAdminOnlyApiContext } from "@/lib/guards/site-admin-api";
import { hasPhiControlCharacters } from "@/lib/helpers/control-characters";
import { requireJsonObjectBody } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

const REQUEST_BODY_MAX_BYTES = 16 * 1024;

const refuse = (code: PhisSiteAddonRequestErrorCode, error: string, status = 409) =>
  NextResponse.json({ error, code }, { status });

/** What this Site asked for, newest first, open and closed, at most 100. */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const requests = (await listPhisSiteAddonRequestsWithDb(getPool(), context.site.id)).map(viewPhisSiteAddonRequest);
  return NextResponse.json({ requests } satisfies PhisSiteAddonRequestListAnswer);
}

/**
 * Asks the operator for an Add-on (`PhisSiteAddonRequestInput`); it need not be installed. A Site holds at
 * most 10 open requests and makes at most 20 within 24 hours (429 `too_many_open`, `too_many_today`).
 */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const parsed = await requireJsonObjectBody(request, "Invalid JSON body.", REQUEST_BODY_MAX_BYTES);
  if (!parsed.ok) return parsed.response;
  const { addonId, note = "", ...unknown } = parsed.body;
  if (
    Object.keys(unknown).length > 0 ||
    typeof addonId !== "string" || addonId.length > 255 || !PHIS_ADDON_ID_PATTERN.test(addonId) ||
    typeof note !== "string" || note.trim().length > PHIS_SITE_ADDON_REQUEST_NOTE_MAX ||
    hasPhiControlCharacters(note, { lines: true })
  ) {
    return NextResponse.json(
      { error: `addonId (@scope/name) is required; note is text of at most ${PHIS_SITE_ADDON_REQUEST_NOTE_MAX} characters without control characters.` },
      { status: 400 },
    );
  }
  const states = await readPhisAddonSiteStates(getPool(), addonId);
  if (states.some((state) => state.siteId === context.site.id && state.requestedEnabled)) {
    return refuse("already_enabled", "The Site has this Add-on.");
  }
  const outcome = await withTransaction((client) => createPhisSiteAddonRequestWithDb(client, {
    siteId: context.site.id,
    addonId,
    userId: context.session.userId,
    note: note.trim(),
  }));
  if (!outcome.ok) {
    if (outcome.reason === "already_requested") return refuse("already_requested", "An open request for this Add-on exists.");
    return refuse(
      outcome.reason,
      outcome.reason === "too_many_open"
        ? `The Site has ${PHIS_SITE_ADDON_REQUESTS_OPEN_MAX} open requests; withdraw one first.`
        : `The Site made ${PHIS_SITE_ADDON_REQUESTS_PER_DAY_MAX} requests within a day; try again tomorrow.`,
      429,
    );
  }
  const made = outcome.request;
  logRuntimeEvent("info", "addon.request.created", {
    siteKey: context.site.key,
    userId: context.session.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { addonId },
  });
  await notifyPhisOperatorsOfAddonRequest(context.site.key, { addonId, note: made.note });
  return NextResponse.json(viewPhisSiteAddonRequest(made), { status: 201 });
}

/** Withdraws an open request (`?id=`). */
export async function DELETE(request: NextRequest) {
  const { context, error } = await requireSiteAdminOnlyApiContext(request);
  if (error) return error;
  const id = request.nextUrl.searchParams.get("id")?.trim();
  if (!id) return NextResponse.json({ error: "id is required." }, { status: 400 });
  const outcome = await withdrawPhisSiteAddonRequestWithDb(getPool(), { siteId: context.site.id, id });
  if (outcome === "not_found") return NextResponse.json({ error: "Request not found." }, { status: 404 });
  if (outcome === "closed") return refuse("closed", "The request is closed already.");
  logRuntimeEvent("info", "addon.request.withdrawn", {
    siteKey: context.site.key,
    userId: context.session.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { requestId: id },
  });
  return NextResponse.json({ ok: true });
}
