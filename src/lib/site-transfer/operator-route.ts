import "server-only";

import { NextResponse } from "next/server";

import { getPhiCliSiteByKey } from "@/db/cli-sites.mts";
import { getPhisConfigSync } from "@/lib/config";
import { resolvePhiSiteSourceLocale } from "@/lib/config-files";
import { getPool } from "@/lib/db";
import { isPhiRecord } from "@/lib/helpers/record";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import { buildPhisModulePackages, type PhisSiteTransferModulePackages } from "@/lib/site-transfer/format";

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

/** `{ packages: [{ name, spec }] }`, strictly: the operator's statement of what the Site is built with. */
export function readPhisModulePackagesBody(value: unknown): PhisSiteTransferModulePackages {
  if (!isPhiRecord(value) || !Array.isArray(value.packages)) {
    throw new PhisOperatorRequestError("modulePackages must be { packages: [{ name, spec }] }.");
  }
  return buildPhisModulePackages(value.packages.map((entry, index) => {
    if (!isPhiRecord(entry) || typeof entry.name !== "string" || typeof entry.spec !== "string") {
      throw new PhisOperatorRequestError(`modulePackages.packages[${index}] must be { name, spec }.`);
    }
    return { name: entry.name, spec: entry.spec };
  }));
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

export function answerPhisOperatorError(event: string, siteKey: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof PhisOperatorRequestError) {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  if (error instanceof PhisOperatorConflictError) {
    logRuntimeEvent("warn", event, { message, siteKey, actorRole: "operator" });
    return NextResponse.json({ error: message }, { status: 409 });
  }
  logRuntimeEvent("error", event, { message, siteKey, actorRole: "operator", error: normalizeLogThrowable(error) });
  return NextResponse.json({ error: message }, { status: 500 });
}
