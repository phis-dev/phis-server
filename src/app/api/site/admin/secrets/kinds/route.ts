import { NextRequest } from "next/server";

import { listPhisSecretKindViewsWithDb } from "@/db/server-secret-instances.mts";
import { getPool } from "@/lib/db";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { answerPhisSecretInstanceRoute, phisSecretInstanceScopeOf } from "@/lib/secrets/instance-routes";

export const dynamic = "force-dynamic";

/**
 * The kinds of credential the caller may manage on this Site (`PhisSecretKindListV1`): every kind of every
 * enabled Add-on for the Site Admin, the `ManagerMayManage` kinds of an Add-on whose ladder the caller
 * manages for a Manager, none for anybody else. `?addon` narrows to one Add-on. Each carries the manifest's
 * kind, `MayManage`/`MayGrant` and the Add-ons that declared a use of it. `Cache-Control: no-store`.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const addonId = request.nextUrl.searchParams.get("addon");
  return answerPhisSecretInstanceRoute(context.site.id, async () => ({
    value: { kinds: await listPhisSecretKindViewsWithDb(getPool(), phisSecretInstanceScopeOf(context), { addonId }) },
  }));
}
