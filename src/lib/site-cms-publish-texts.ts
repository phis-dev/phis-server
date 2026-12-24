import "server-only";

import { NextResponse } from "next/server";

import type { SitePublishTexts } from "@/db/site-tree-texts";

/** A list of ids a publish body states; absent is empty, anything but positive integers is refused. */
function readIdList(value: unknown): number[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0)
    ? value as number[]
    : null;
}

/**
 * What a Page or Area publish says about its texts: `texts` (`current` or `submitted`), and the versions and
 * contents it names (CONTENT.md, Publishing with texts).
 */
export function readSiteCmsPublishTexts(
  payload: Record<string, unknown> | null,
  actorUserId: number | null,
): { texts: SitePublishTexts; invalid: null } | { texts: null; invalid: NextResponse } {
  const refuse = (error: string) => ({ texts: null, invalid: NextResponse.json({ error }, { status: 400 }) });
  const mode = payload?.texts;
  if (mode !== "current" && mode !== "submitted") {
    return refuse("texts must be current or submitted.");
  }
  const confirmedVersionIds = readIdList(payload!.confirmedVersionIds);
  const withheldContentIds = readIdList(payload!.withheldContentIds);
  if (!confirmedVersionIds || !withheldContentIds) {
    return refuse("confirmedVersionIds and withheldContentIds must be lists of positive ids.");
  }
  if (mode === "submitted") {
    return payload!.withheldContentIds === undefined
      ? { texts: { mode, confirmedVersionIds }, invalid: null }
      : refuse("A release of a submission withholds no text.");
  }
  return { texts: { mode, actorUserId, confirmedVersionIds, withheldContentIds }, invalid: null };
}

/**
 * What a Module selection, Navigation or Theme publish says about a submission: `submitted: true` releases
 * the revision put forward and nothing else (CONTENT.md, Submission). Left out, it is the Builder's publish.
 */
export function readSiteCmsPublishSubmitted(
  payload: { submitted?: unknown } | null,
  revisionId: number | null,
): { submitted: boolean; invalid: null } | { submitted: null; invalid: NextResponse } {
  const refuse = (error: string) => ({ submitted: null, invalid: NextResponse.json({ error }, { status: 400 }) });
  const value = payload?.submitted;
  if (value !== undefined && typeof value !== "boolean") {
    return refuse("submitted must be true or false.");
  }
  return value === true && revisionId == null
    ? refuse("Releasing a submission names its revisionId.")
    : { submitted: value === true, invalid: null };
}
