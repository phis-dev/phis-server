import { NextRequest, NextResponse } from "next/server";

import { listPhisTaxRateChanges, readPhisTaxProfile } from "@/db/taxes.mts";
import { getPool } from "@/lib/db";
import { requireSiteBillingApiContext } from "@/lib/guards/site-admin-api";
import { readRequestBody } from "@/lib/helpers/request";
import { proposePhisTaxRateChange, type PhisTaxRateChangeRequest } from "@/lib/taxes/rate-table";
import { decodePhisTaxCursor, phisTaxActorOf, phisTaxErrorResponse, phisTaxPage, readPhisTaxLimitParam } from "@/lib/taxes/routes";
import { PhisTaxError } from "@/lib/taxes/validation";
import type { PhisTaxRateChange } from "@/lib/taxes/types";

export const dynamic = "force-dynamic";

const STATES: readonly PhisTaxRateChange["state"][] = ["proposed", "confirmed", "rejected", "superseded"];
const ROW_FIELDS = ["country", "region", "category", "taxability", "rate", "jurisdiction", "label", "flags"] as const;
const CHANGE_FIELDS = ["rate", "taxability", "label", "jurisdiction", "flags"] as const;

const pick = (value: unknown, fields: readonly string[]) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PhisTaxError("invalid_input", "row and changes are objects.");
  const source = value as Record<string, unknown>;
  const unknown = Object.keys(source).filter(field => !fields.includes(field));
  if (unknown.length) throw new PhisTaxError("invalid_input", `Not a field here: ${unknown.join(", ")}.`);
  return source;
};

/**
 * A rates profile's change log (Admin and Accountant), newest first: `?state=proposed|confirmed|rejected|superseded`,
 * `limit` (1-100, default 50), `cursor`. Answers `{ changes, cursor }`, each a `PhisTaxRateChange` with who
 * proposed and who decided it. `404` for no such profile.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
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
 * Proposes a change of a rates profile's table, recorded as the acting person's (Admin and Accountant):
 * `{ kind: "open", row: { country, region, category, taxability, rate, jurisdiction, label, flags }, validFrom, validTo? }`,
 * `{ kind: "replace", rateId, validFrom, changes: { rate?, taxability?, label?, jurisdiction?, flags? } }` or
 * `{ kind: "close", rateId, validTo }`. Nothing of the table changes until a person confirms it; a newer
 * proposal for a row supersedes the pending one. Answers `201` with `{ change }`.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ key: string }> }) {
  const { context, error } = await requireSiteBillingApiContext(request);
  if (error) return error;
  try {
    const { key } = await params;
    const body = await readRequestBody(request);
    let change: PhisTaxRateChangeRequest;
    if (body.kind === "open") {
      if (body.validTo !== undefined && body.validTo !== null && typeof body.validTo !== "string") throw new PhisTaxError("invalid_input", "validTo is a date or null.");
      change = { kind: "open", row: pick(body.row, ROW_FIELDS), validFrom: body.validFrom as string, validTo: (body.validTo as string | null | undefined) ?? null };
    } else if (body.kind === "replace") {
      if (typeof body.rateId !== "string") throw new PhisTaxError("invalid_input", "rateId names the row.");
      const changes = pick(body.changes, CHANGE_FIELDS);
      if (Object.keys(changes).length === 0) throw new PhisTaxError("invalid_input", "changes names what changes: rate, taxability, label, jurisdiction or flags.");
      change = { kind: "replace", rateId: body.rateId, validFrom: body.validFrom as string, changes: changes as Extract<PhisTaxRateChangeRequest, { kind: "replace" }>["changes"] };
    } else if (body.kind === "close") {
      if (typeof body.rateId !== "string") throw new PhisTaxError("invalid_input", "rateId names the row.");
      change = { kind: "close", rateId: body.rateId, validTo: body.validTo as string };
    } else throw new PhisTaxError("invalid_input", "kind is open, replace or close.");
    return NextResponse.json({ change: await proposePhisTaxRateChange(getPool(), context.site.id, key, change, phisTaxActorOf(context)) }, { status: 201 });
  } catch (failure) {
    return phisTaxErrorResponse(failure);
  }
}
