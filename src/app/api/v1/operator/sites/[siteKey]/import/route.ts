import { NextResponse, type NextRequest } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { getPool } from "@/lib/db";
import { isPhiRecord } from "@/lib/helpers/record";
import { applyPhisSiteImport } from "@/lib/site-transfer/apply";
import { listPhisSiteTransferParts, readPhisSiteTransferFile, readPhisSiteTransferParts } from "@/lib/site-transfer/format";
import {
  answerPhisOperatorError,
  PhisOperatorConflictError,
  PhisOperatorRequestError,
  readPhisBooleanBody,
  readPhisModulePackagesBody,
  resolvePhisOperatorSite,
} from "@/lib/site-transfer/operator-route";
import { planPhisSiteImport } from "@/lib/site-transfer/plan";
import { readPhisSiteImportTarget } from "@/lib/site-transfer/snapshot";

export const dynamic = "force-dynamic";

/**
 * Plans, and unless it is a dry run applies, a transfer file on a Site, for `phis site import`. Route class `operator`.
 *
 * Body: `{ file, parts?: string[], modulePackages: { packages }, dryRun, publish, force }`. `parts` absent
 * is every part the file holds. Answer: the plan (`PhisSiteImportPlanReport`); applied, the same with
 * `applied` and `translationsWritten`. A plan with blockers is answered 409 with the plan as `plan`, and
 * nothing is written. Internal token only; the Site is the one in the address.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ siteKey: string }> }) {
  const guardError = await guardApiV1(request, { requireInternalToken: true });
  if (guardError) {
    return guardError;
  }
  const { siteKey } = await context.params;
  try {
    const body = await request.json().catch(() => null) as unknown;
    if (!isPhiRecord(body)) throw new PhisOperatorRequestError("The body must be a JSON object.");
    let file;
    let requested;
    try {
      file = readPhisSiteTransferFile(body.file);
      if (body.parts !== undefined && (!Array.isArray(body.parts) || body.parts.some((part) => typeof part !== "string"))) {
        throw new Error("parts must be a list of part names.");
      }
      requested = body.parts === undefined ? listPhisSiteTransferParts(file) : readPhisSiteTransferParts(body.parts as string[]);
    } catch (error) {
      throw new PhisOperatorRequestError(error instanceof Error ? error.message : String(error));
    }
    const modulePackages = readPhisModulePackagesBody(body.modulePackages);
    const dryRun = readPhisBooleanBody(body, "dryRun");
    const publish = readPhisBooleanBody(body, "publish");
    const force = readPhisBooleanBody(body, "force");
    const site = await resolvePhisOperatorSite(siteKey);
    if (!site) {
      return NextResponse.json({ error: `No Site has the key "${siteKey}".` }, { status: 404 });
    }
    const target = await readPhisSiteImportTarget(getPool(), site, file, requested, modulePackages);
    let plan;
    try {
      plan = planPhisSiteImport(file, target, { parts: requested, dryRun, publish, force });
    } catch (error) {
      throw new PhisOperatorRequestError(error instanceof Error ? error.message : String(error));
    }
    if (dryRun) {
      return NextResponse.json(plan.report);
    }
    if (!plan.report.ready) {
      return NextResponse.json({ error: plan.report.blockers.join(" "), plan: plan.report }, { status: 409 });
    }
    try {
      return NextResponse.json(await applyPhisSiteImport(site, file, plan, { kind: "operator" }));
    } catch (error) {
      throw new PhisOperatorConflictError(error instanceof Error ? error.message : String(error));
    }
  } catch (error) {
    return answerPhisOperatorError("site.import.failed", siteKey, error);
  }
}
