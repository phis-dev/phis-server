import { NextResponse, type NextRequest } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { resolvePhisOperatorSite } from "@/lib/site-transfer/operator-route";
import { answerPhisSiteExport } from "@/lib/site-transfer/transfer-route";

export const dynamic = "force-dynamic";

/**
 * Reads a Site's published Builder state as a transfer file, for `phis site export`. Route class `operator`.
 *
 * Body: `{ parts?: string[] }` -- `parts` absent is every part but `settings`. Answer: `{ file }`, the
 * transfer file (CLI.md, "Site export and import"), read from one snapshot of the database (read-only
 * REPEATABLE READ), so a publish meanwhile cannot tear it. Its Module packages are those of the releases the
 * Site runs, as its hosts reported them; 409 `no_build_report` where none has. Internal token only; the Site
 * is the one in the address.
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
  return answerPhisSiteExport(request, site, "operator");
}
