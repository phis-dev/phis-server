import "server-only";

import { NextResponse } from "next/server";

import { normalizeNullableInteger, normalizeString } from "@/lib/helpers/request";

/**
 * What the queue and ticket-type administration routes read out of a body, and how they refuse.
 *
 * Shared rather than repeated because the four routes have to agree: a key that one of them accepts and
 * another does not is a Site that can create a row it cannot then edit.
 */

/**
 * A key, spelled as the schema spells one.
 *
 * The same shape a Module's declared seed uses, and for the same reason: `UNIQUE (site_id, key)` is what
 * finds a row again. Keys are never edited afterwards -- renaming one would not rename the row, it would
 * make the next publish create a second one beside it -- so this is the only place one is accepted.
 */
export function readSupportAdministrationKey(value: unknown) {
  const key = normalizeString(value).toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(key) ? key : null;
}

/** What the Site calls the thing, which unlike its key is the Site's to change whenever it likes. */
export function readSupportAdministrationName(value: unknown) {
  const name = normalizeString(value);
  return name.length > 0 && name.length <= 128 ? name : null;
}

/**
 * The 400 for a number field that was sent and is not a whole number, or null where there is none.
 *
 * Absent, null and blank are "not given", which a route reads as "leave it", "clear it" or a default;
 * `"30 days"` must not be read as any of those.
 */
export function refuseSupportIntegers(body: Record<string, unknown>, fields: readonly string[]) {
  const invalid = fields.find((field) => {
    const value = body[field];
    const given = value !== undefined && value !== null && !(typeof value === "string" && !value.trim());
    return given && normalizeNullableInteger(value) === null;
  });
  return invalid ? NextResponse.json({ error: `Invalid ${invalid} value.` }, { status: 400 }) : null;
}

/** `true`, `false`, or absent -- which for a retirement means "leave it as it is". */
export function readSupportFlag(value: unknown) {
  if (typeof value === "boolean") {
    return value;
  }
  const normalized = normalizeString(value).toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return undefined;
}

/**
 * The requester allowance, which is a pair or nothing at all.
 *
 * Three answers rather than two. `undefined` is "the body did not mention it", `null` is "remove the
 * limit", and a pair is "this many per period" -- and the middle one has to be sayable, because a Site
 * that set a limit and wants it gone would otherwise have no way to say so that is not also "leave it".
 *
 * The two halves are read together because the schema refuses them apart: a count with no period does
 * not say five of what. Returning `false` is how a half-written pair is reported, so the route can
 * refuse it as a malformed request instead of letting the constraint do it as a 500.
 */
export function readSupportAllowanceInput(value: unknown) {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== "object") {
    return false as const;
  }
  const pair = value as { limit?: unknown; period?: unknown };
  const limit = normalizeNullableInteger(pair.limit);
  const period = normalizeNullableInteger(pair.period);
  if (limit == null || limit < 0 || (period !== 1 && period !== 2)) {
    return false as const;
  }
  return { limit, period: period as 1 | 2 };
}

/**
 * Turns a refusal this module raised into a 409, and lets everything else through to the handler.
 *
 * 409 rather than 400: a duplicate key, a group that is not there, the last entry queue -- none of them
 * is a malformed request. They are requests the Site's current state will not accept, and telling the
 * two apart is what lets an interface say "this will not work" rather than "you typed it wrong".
 */
export function refuseSupportAdministration(
  cause: unknown,
  errorType: new (...args: never[]) => Error,
) {
  if (cause instanceof errorType) {
    return NextResponse.json({ error: cause.message }, { status: 409 });
  }
  throw cause;
}
