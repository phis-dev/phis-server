import "server-only";

import { NextResponse } from "next/server";
import type { PhisTaxErrorCode } from "@phis/contracts/taxes";

import type { PhisStoredTaxRate } from "@/db/taxes.mts";
import { PhiServiceProviderUnavailableError } from "@/lib/addons/services";

import { PhisTaxError, requirePhisTaxDate } from "./validation.ts";
import type { PhisTaxActor, PhisTaxProfile, PhisTaxRateSourceRecord } from "./types.ts";

/**
 * What the Accounting > Taxes routes of the Site API share (design/TAXES.md section 20, the admin routes the
 * owner approved on 2026-12-06): the refusal of `taxes:v1` as an answer, the list paging, and the shapes a
 * profile and a rate source are shown in -- without credentials, grants or account identity.
 */

const STATUS: Partial<Record<PhisTaxErrorCode, number>> = {
  invalid_input: 400,
  forbidden: 403,
  not_found: 404,
  invalid_state: 409,
  idempotency_conflict: 409,
  rate_limited: 429,
  provider_unavailable: 503,
  profile_unavailable: 503,
};

/**
 * `{ error, code }` with the status of the code; a code these routes do not otherwise name answers `409`. A
 * tax service or rate source that is not installed or not ready for the Site is `503 provider_unavailable`.
 */
export function phisTaxErrorResponse(error: unknown) {
  if (error instanceof PhisTaxError) return NextResponse.json({ error: error.message, code: error.code }, { status: STATUS[error.code] ?? 409 });
  if (error instanceof PhiServiceProviderUnavailableError) {
    return NextResponse.json({ error: "The rate source is not available for this Site.", code: "provider_unavailable" }, { status: 503 });
  }
  throw error;
}

/** The acting person of a guarded request, as the change log records them. */
export const phisTaxActorOf = (context: { session: { userId: number } }): PhisTaxActor => ({ kind: "user", userId: context.session.userId });

/** `limit` 1 to 100, default 50. */
export function readPhisTaxLimitParam(value: string | null): number {
  if (value === null || value === "") return 50;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new PhisTaxError("invalid_input", "limit is 1 to 100.");
  return limit;
}

/** A date parameter `YYYY-MM-DD`, or `null` where it is not given. */
export function readPhisTaxDateParam(value: string | null, name: string): string | null {
  return value === null || value === "" ? null : requirePhisTaxDate(value, name);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The opaque cursor of a list: the id of the last row a page answered (for recordings, the payment and refund). */
export function encodePhisTaxCursor(parts: readonly (string | null)[] | null): string | null {
  return parts ? Buffer.from(parts.map(part => part ?? "").join("|")).toString("base64url") : null;
}

export function decodePhisTaxCursor(value: string | null, size: 1 | 2): (string | null)[] | null {
  if (value === null || value === "") return null;
  const parts = Buffer.from(value, "base64url").toString("utf8").split("|");
  if (parts.length !== size || !UUID.test(parts[0]!) || parts.slice(1).some(part => part !== "" && !UUID.test(part))) {
    throw new PhisTaxError("invalid_input", "cursor is the one a listing answered.");
  }
  return parts.map(part => (part === "" ? null : part));
}

/** A page of `limit` rows read as `limit + 1`: the rows and the cursor to the next page, `null` at the end. */
export function phisTaxPage<T>(rows: readonly T[], limit: number, cursorOf: (row: T) => readonly (string | null)[]) {
  const page = rows.slice(0, limit);
  return { rows: page, cursor: rows.length > limit ? encodePhisTaxCursor(cursorOf(page[page.length - 1]!)) : null };
}

/** A profile as Accounting shows it: no credentials, no account identity, no grants. */
export function phisTaxProfileView(profile: PhisTaxProfile) {
  return {
    key: profile.key, providerKey: profile.providerKey, providerAddonId: profile.providerAddonId, mode: profile.mode,
    state: profile.retired ? "retired" as const : profile.enabled ? "enabled" as const : "disabled" as const,
    homeCountry: profile.homeCountry, probedAt: profile.probedAt, features: profile.features,
  };
}

/** A rate source as Accounting and Settings show it: its place in the order and what it declared, no credentials. */
export function phisTaxSourceView(source: PhisTaxRateSourceRecord) {
  return { key: source.key, providerKey: source.providerKey, providerAddonId: source.providerAddonId, position: source.position, probe: source.probe, probedAt: source.probedAt };
}

/** A rate row as `PhisTaxRate` with `silentSince`, without Core's internal milli rate. */
export function phisTaxRateView(row: PhisStoredTaxRate) {
  const { rateMilli: _milli, ...rate } = row;
  return rate;
}
