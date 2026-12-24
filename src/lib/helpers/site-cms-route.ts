import "server-only";

import { NextResponse, type NextRequest } from "next/server";

import { readPhiBoundedJson } from "./request";

/** A publish, save or submit body, at most `PHI_JSON_BODY_MAX_BYTES`; null where it is longer or no JSON. */
export async function readSiteCmsRequestJson(request: NextRequest) {
  const read = await readPhiBoundedJson(request);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as `request.json()` answers
  return (read.tooLarge ? null : read.value) as any;
}

export function readSiteCmsRequestSearchParam(request: NextRequest, key: string) {
  const value = new URL(request.url).searchParams.get(key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readSiteCmsErrorDetail(error: unknown) {
  if (!error || typeof error !== "object") {
    return null;
  }

  const detail = (error as { detail?: unknown }).detail;
  return typeof detail === "string" && detail.trim().length > 0 ? detail.trim() : null;
}

export function readSiteCmsErrorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }

  return fallback;
}

export function readSiteCmsRevisionId(value: unknown) {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : null;
  return typeof numeric === "number" && Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

export function readSiteCmsRevisionIds(value: unknown) {
  if (Array.isArray(value)) {
    return value
      .map((entry) => readSiteCmsRevisionId(entry))
      .filter((entry): entry is number => entry != null);
  }

  if (typeof value === "string" && value.trim().length > 0) {
    return value
      .split(",")
      .map((entry) => readSiteCmsRevisionId(entry))
      .filter((entry): entry is number => entry != null);
  }

  return [];
}

/**
 * The revision a publish names, in the query or the body. Naming none publishes the open Working Draft, so
 * a value that is no revision id is refused rather than read as none.
 */
export function readSiteCmsPublishRevision(
  request: NextRequest,
  payload: { revisionId?: unknown } | null,
): { revisionId: number | null; invalid: null } | { revisionId: null; invalid: NextResponse } {
  const value = readSiteCmsRequestSearchParam(request, "revisionId") ?? payload?.revisionId ?? null;
  if (value === null || (typeof value === "string" && !value.trim())) {
    return { revisionId: null, invalid: null };
  }
  const revisionId = readSiteCmsRevisionId(value);
  return revisionId === null
    ? { revisionId: null, invalid: NextResponse.json({ error: "Invalid revisionId." }, { status: 400 }) }
    : { revisionId, invalid: null };
}

/**
 * The revision a Navigation or Theme save builds on. It has to be stated: `null` says nothing was stored,
 * an absent or unreadable value is refused.
 */
export function readSiteCmsBaseRevision(
  payload: { baseRevisionId?: unknown } | null,
): { baseRevisionId: number | null; invalid: null } | { baseRevisionId: null; invalid: NextResponse } {
  if (payload?.baseRevisionId === null) {
    return { baseRevisionId: null, invalid: null };
  }
  const baseRevisionId = readSiteCmsRevisionId(payload?.baseRevisionId);
  return baseRevisionId === null
    ? {
        baseRevisionId: null,
        invalid: NextResponse.json({ error: "baseRevisionId must be a revision id or null." }, { status: 400 }),
      }
    : { baseRevisionId, invalid: null };
}
