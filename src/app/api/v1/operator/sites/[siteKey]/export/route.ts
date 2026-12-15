import { NextResponse, type NextRequest } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { isPhiRecord } from "@/lib/helpers/record";
import { readPhisSiteTransferParts } from "@/lib/site-transfer/format";
import {
  answerPhisOperatorError,
  PhisOperatorRequestError,
  readPhisModulePackagesBody,
  resolvePhisOperatorSite,
} from "@/lib/site-transfer/operator-route";
import { readPhisSiteSnapshotConsistently } from "@/lib/site-transfer/snapshot";

export const dynamic = "force-dynamic";

/**
 * Reads a Site's published Builder state as a transfer file, for `phis site export`. Route class `operator`.
 *
 * Body: `{ parts?: string[], modulePackages: { packages: [{ name, spec }] } }` -- `parts` absent is every
 * part but `settings`; the packages are the operator's desired state, which the Server does not read
 * itself. Answer: `{ file }`, the transfer file (CLI.md, "Site export and import"), read from one snapshot
 * of the database (read-only REPEATABLE READ), so a publish meanwhile cannot tear it. Internal token only;
 * the Site is the one in the address.
 */
export async function POST(request: NextRequest, context: { params: Promise<{ siteKey: string }> }) {
  const guardError = await guardApiV1(request, { token: "operator" });
  if (guardError) {
    return guardError;
  }
  const { siteKey } = await context.params;
  try {
    const body = await request.json().catch(() => null) as unknown;
    if (!isPhiRecord(body)) throw new PhisOperatorRequestError("The body must be a JSON object.");
    if (body.parts !== undefined && (!Array.isArray(body.parts) || body.parts.some((part) => typeof part !== "string"))) {
      throw new PhisOperatorRequestError("parts must be a list of part names.");
    }
    let parts;
    try {
      parts = readPhisSiteTransferParts(body.parts as string[] | undefined);
    } catch (error) {
      throw new PhisOperatorRequestError(error instanceof Error ? error.message : String(error));
    }
    const modulePackages = readPhisModulePackagesBody(body.modulePackages);
    const site = await resolvePhisOperatorSite(siteKey);
    if (!site) {
      return NextResponse.json({ error: `No Site has the key "${siteKey}".` }, { status: 404 });
    }
    const file = await readPhisSiteSnapshotConsistently(site, parts, modulePackages);
    return NextResponse.json({ file });
  } catch (error) {
    return answerPhisOperatorError("site.export.failed", siteKey, error);
  }
}
