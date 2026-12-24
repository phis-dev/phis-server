import { NextResponse, type NextRequest } from "next/server";

import { answerPhisAddonNotFound, listPhisSiteAddonCommands, readPhisAddonPathId } from "@/lib/addons/site-commands";
import { requireSiteStaffApiContext } from "@/lib/guards/site-admin-api";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ scope: string; name: string }> };

/** The commands of an Add-on the Site has, for Staff (`PhisSiteAddonCommandListAnswer`). */
export async function GET(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteStaffApiContext(request);
  if (error) return error;
  const { scope, name } = await params;
  const answer = await listPhisSiteAddonCommands(context.site.id, readPhisAddonPathId(scope, name), context.session.userId);
  return answer ? NextResponse.json(answer) : answerPhisAddonNotFound();
}
