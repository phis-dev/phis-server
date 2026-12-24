import { NextResponse, type NextRequest } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { resolvePhisOperatorSite } from "@/lib/site-transfer/operator-route";
import { answerPhisSiteImport } from "@/lib/site-transfer/transfer-route";

export const dynamic = "force-dynamic";

/**
 * Plans, and unless it is a dry run applies, a transfer file on a Site, for `phis site import`. Route class `operator`.
 *
 * Body: `{ file, parts?: string[], dryRun, publish, force, ignoreModuleFingerprint }`. `parts` absent is every
 * part the file holds. `force` writes over open Working Drafts; `ignoreModuleFingerprint` writes trees from
 * another Module package set, and where no host has reported one (409 `no_build_report` without it). Answer:
 * the plan (`PhisSiteImportPlanReport`, trees checked by the Builder's validation, a dry run's too); applied,
 * the same with `applied` and `translationsWritten`. A plan with blockers is answered 409 with the plan as
 * `plan`, and nothing is written. An import that stops part way answers `{ error, failedScope, applied }`:
 * 409 where another write stood in the way, 500 otherwise (logged with its stack). Internal token only;
 * the Site is the one in the address.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ siteKey: string }> }) {
  const guardError = await guardApiV1(request, { token: "operator" });
  if (guardError) {
    return guardError;
  }
  const { siteKey } = await context.params;
  const site = await resolvePhisOperatorSite(siteKey);
  if (!site) {
    return NextResponse.json({ error: `No Site has the key "${siteKey}".` }, { status: 404 });
  }
  return answerPhisSiteImport(request, site, { actor: { kind: "operator" }, member: null });
}
