import type { NextRequest } from "next/server";

import { requireSiteReviewApiContext } from "@/lib/guards/site-admin-api";
import { answerPhisSiteExport } from "@/lib/site-transfer/transfer-route";

export const dynamic = "force-dynamic";

/**
 * The Site's published Builder state as a transfer file (`PhisSiteExportInput` -> `PhisSiteExportAnswer`),
 * for a member with a review role (builder, author, publisher, maintainer, admin). Reads only.
 */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteReviewApiContext(request);
  if (error) return error;
  return answerPhisSiteExport(request, context.site, "member");
}
