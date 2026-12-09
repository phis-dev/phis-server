import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxRateChanges, readPhisTaxProfile } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteAccountingSettingsApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { proposePhisTaxRateChange, type PhisTaxRateChangeRequest } from "@/lib/taxes/rate-table";
import {
  decodePhisTaxCursor, phisTaxActorOf, phisTaxErrorResponse, phisTaxOptionalDate, phisTaxOptionalText, phisTaxPage, phisTaxRateFlagsOf,
  phisTaxRequiredDate, phisTaxRequiredText, readPhisTaxLimitParam,
} from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";
import type { PhisTaxRateChange } from "@/lib/taxes/types";

export const dynamic = "force-dynamic";

const STATES: readonly PhisTaxRateChange["state"][] = ["proposed", "confirmed", "rejected", "superseded"];
const KIND_FIELDS = {
  open: ["kind", "country", "region", "category", "taxability", "rate", "jurisdiction", "label", "flags", "validFrom", "validTo"],
  replace: ["kind", "rateId", "validFrom", "rate", "taxability", "label", "jurisdiction", "flags"],
  close: ["kind", "rateId", "validTo"],
} as const;

/**
 * A rates profile's change log (Accounting > Settings: Manager on the accounting ladder, and the Admin), newest first: `?state=proposed|confirmed|rejected|superseded`,
 * `limit` (1-100, default 50), `cursor`. Answers `{ changes, cursor }`, each a `PhisTaxRateChange` with who
 * proposed and who decided it. `404` for no such profile.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const { key } = await params;
    const query = request.nextUrl.searchParams;
    const state = query.get("state") || null;
    if (state !== null && !STATES.includes(state as PhisTaxRateChange["state"])) throw new PhisTaxError("invalid_input", `state is one of ${STATES.join(", ")}.`);
    const limit = readPhisTaxLimitParam(query.get("limit"));
    const after = decodePhisTaxCursor(query.get("cursor"), 1)?.[0] ?? null;
    if (!await readPhisTaxProfile(getPool(), context.site.id, key)) throw new PhisTaxError("not_found", "No such tax profile.");
    const page = phisTaxPage(await listPhisTaxRateChanges(getPool(), context.site.id, { profileKey: key, state: state as PhisTaxRateChange["state"] | null, limit: limit + 1, after }),
      limit, change => [change.id]);
    return NextResponse.json({ changes: page.rows, cursor: page.cursor });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}

/**
 * Proposes a change of a rates profile's table, recorded as the acting person's (Manager on the accounting ladder, and the Admin), with flat
 * fields (a relay form sends no objects), `""` for an optional text meaning `null`; `flags` lists `reverse-charge`
 * and `sourced`:
 * `{ kind: "open", country, region: string | null, category, taxability, rate (as shown, "8.1"), jurisdiction, label, flags, validFrom, validTo: string | null }`,
 * `{ kind: "replace", rateId, validFrom, rate?, taxability?, label?, jurisdiction?, flags? }` (absent or `null` is
 * unchanged, at least one change) or `{ kind: "close", rateId, validTo }`. Nothing of the table changes until a
 * person confirms it; a newer proposal for a row supersedes the pending one. Answers `201` with `{ change }`.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { context, error } = await requireSiteAccountingSettingsApiContext(request);
  if (error) return error;
  try {
    const { key } = await params;
    const body = await readRequestBody(request);
    let change: PhisTaxRateChangeRequest;
    if (body.kind !== "open" && body.kind !== "replace" && body.kind !== "close") throw new PhisTaxError("invalid_input", "kind is open, replace or close.");
    const unknown = Object.keys(body).filter(field => !(KIND_FIELDS[body.kind as keyof typeof KIND_FIELDS] as readonly string[]).includes(field));
    if (unknown.length) throw new PhisTaxError("invalid_input", `Not a field of ${body.kind}: ${unknown.join(", ")}.`);
    if (body.kind === "open") {
      change = {
        kind: "open", validFrom: phisTaxRequiredDate(body.validFrom, "validFrom"), validTo: phisTaxOptionalDate(body.validTo, "validTo"),
        row: {
          country: phisTaxRequiredText(body.country, "country"), region: phisTaxOptionalText(body.region, "region"), category: phisTaxRequiredText(body.category, "category"),
          taxability: phisTaxRequiredText(body.taxability, "taxability"), rate: phisTaxRequiredText(body.rate, "rate"),
          jurisdiction: phisTaxRequiredText(body.jurisdiction, "jurisdiction"), label: phisTaxRequiredText(body.label, "label"), flags: phisTaxRateFlagsOf(body.flags),
        } as Extract<PhisTaxRateChangeRequest, { kind: "open" }>["row"],
      };
    } else if (body.kind === "replace") {
      const changes: Record<string, unknown> = {};
      for (const field of ["rate", "taxability", "label", "jurisdiction"] as const) {
        const value = phisTaxOptionalText(body[field], field);
        if (value !== null) changes[field] = value;
      }
      if (body.flags !== undefined && body.flags !== null) changes.flags = phisTaxRateFlagsOf(body.flags);
      if (Object.keys(changes).length === 0) throw new PhisTaxError("invalid_input", "Name what changes: rate, taxability, label, jurisdiction or flags.");
      change = {
        kind: "replace", rateId: phisTaxRequiredText(body.rateId, "rateId"), validFrom: phisTaxRequiredDate(body.validFrom, "validFrom"),
        changes: changes as Extract<PhisTaxRateChangeRequest, { kind: "replace" }>["changes"],
      };
    } else change = { kind: "close", rateId: phisTaxRequiredText(body.rateId, "rateId"), validTo: phisTaxRequiredDate(body.validTo, "validTo") };
    return NextResponse.json({ change: await proposePhisTaxRateChange(getPool(), context.site.id, key, change, phisTaxActorOf(context)) }, { status: 201 });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
