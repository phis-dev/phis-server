import "server-only";

import { NextResponse } from "next/server";

import { getPhiCliSiteByKey } from "@/db/cli-sites.mts";
import { getPhisConfigSync } from "@/lib/config";
import { resolvePhiSiteSourceLocale } from "@/lib/config-files";
import { getPool } from "@/lib/db";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";

/*
 * What the operator routes under `/api/v1/operator/sites/{siteKey}` share (route class `operator`, API.md).
 *
 * The CLI posts here for the writes it cannot make itself: the Builder's save and publish functions live
 * behind `server-only`, and a second copy of them in the CLI would be a second validation path. The Site
 * is the one in the address -- the object of the call, never taken from a header, because the caller is
 * the operator and not a Site runtime. A disabled Site is reachable: setting one up before it opens is
 * what these routes are for.
 */

export type PhisOperatorSite = { id: number; key: string; sourceLocale: string; defaultLocale: string };

export async function resolvePhisOperatorSite(siteKey: string): Promise<PhisOperatorSite | null> {
  const site = await getPhiCliSiteByKey(getPool(), siteKey.trim().toLowerCase());
  if (!site) return null;
  return {
    id: site.id,
    key: site.key,
    sourceLocale: resolvePhiSiteSourceLocale(getPhisConfigSync(), site.key),
    defaultLocale: site.defaultLocale,
  };
}

export function readPhisBooleanBody(record: Record<string, unknown>, key: string) {
  const value = record[key];
  if (typeof value !== "boolean") throw new PhisOperatorRequestError(`${key} must be true or false.`);
  return value;
}

/** A request the route refuses as malformed (400), as opposed to one it could not carry out (409/500). */
export class PhisOperatorRequestError extends Error {}

/** A request the route understood and refuses (409): a plan with blockers, a scope that conflicts. */
export class PhisOperatorConflictError extends Error {}

/** What a member reads of a fault: its message may name tables or hosts, so it goes to the log alone. */
export const PHIS_TRANSFER_FAULT_TEXT = "The call failed on the server. The reason is in the server log.";

export function answerPhisOperatorError(event: string, siteKey: string, error: unknown, actorRole: "operator" | "member" = "operator") {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof PhisOperatorRequestError) {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  if (error instanceof PhisOperatorConflictError) {
    logRuntimeEvent("warn", event, { message, siteKey, actorRole });
    return NextResponse.json({ error: message }, { status: 409 });
  }
  logRuntimeEvent("error", event, { message, siteKey, actorRole, error: normalizeLogThrowable(error) });
  return NextResponse.json({ error: actorRole === "operator" ? message : PHIS_TRANSFER_FAULT_TEXT }, { status: 500 });
}
