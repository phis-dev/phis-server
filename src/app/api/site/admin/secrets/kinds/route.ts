import { NextRequest } from "next/server";

import { listPhisSecretKindViewsWithDb } from "@/db/server-secret-instances.mts";
import { getPool } from "@/lib/db";
import { readPhiGrantLocale } from "@/lib/grants-api";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { answerPhisSecretInstanceRoute, phisSecretInstanceScopeOf } from "@/lib/secrets/instance-routes";
import { translatePhisSecretKindViews } from "@/lib/secrets/kind-texts";

export const dynamic = "force-dynamic";

/**
 * The kinds of credential the caller may manage on this Site (`PhisSecretKindListV1`): every kind of every
 * enabled Add-on for the Site Admin, the `ManagerMayManage` kinds of an Add-on whose ladder the caller
 * manages for a Manager, none for anybody else. `?addon` narrows to one Add-on. Each carries the manifest's
 * kind, `MayManage`/`MayGrant` and the Add-ons that declared a use of it. `?locale=` translates the kinds' and
 * fields' labels and descriptions from the Add-on's `sourceLocale` into that language, one batch per Add-on, as
 * `GET /api/site/grants` does for duties (`400` for a language the catalogue does not know); without it they
 * stand as written. `Cache-Control: no-store`.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const asked = readPhiGrantLocale(request);
  if (asked.error) return asked.error;
  const addonId = request.nextUrl.searchParams.get("addon");
  return answerPhisSecretInstanceRoute(context.site.id, async () => {
    const scope = phisSecretInstanceScopeOf(context);
    const views = await listPhisSecretKindViewsWithDb(getPool(), scope, { addonId });
    const sourceLocales = new Map([...scope.manifests].map(([id, manifest]) => [id, manifest.sourceLocale]));
    return { value: { kinds: await translatePhisSecretKindViews(views, sourceLocales, asked.locale) } };
  });
}
