import { NextRequest } from "next/server";

import { createPhisSecretInstanceWithDb, listPhisSecretInstancesWithDb } from "@/db/server-secret-instances.mts";
import { getPool } from "@/lib/db";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import {
  answerPhisSecretInstanceRoute,
  phisSecretInstanceScopeOf,
  readPhisSecretInstanceBody,
} from "@/lib/secrets/instance-routes";
import { requirePhiSecretKeyring } from "@/lib/secrets/resolver";

export const dynamic = "force-dynamic";

/**
 * The secret instances the caller may see on this Site (`PhisSecretInstanceListV1`): all of them for the
 * Site Admin, those of the kinds a Manager may manage for a Manager. `?addon` and `?kind` narrow. Metadata
 * and public fields only, never a secret value. `Cache-Control: no-store`.
 */
export async function GET(request: NextRequest) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const params = request.nextUrl.searchParams;
  return answerPhisSecretInstanceRoute(context.site.id, async () => ({
    value: {
      instances: await listPhisSecretInstancesWithDb(getPool(), phisSecretInstanceScopeOf(context), {
        addonId: params.get("addon"),
        kind: params.get("kind"),
      }),
    },
  }));
}

/**
 * Creates a secret instance (`PhisSecretInstanceCreateRequest`: `addonId`, `kind`, `label`, `fields` with
 * every field of the kind) and answers `201` with its `PhisSecretInstanceInfo`. The Site Admin, or a
 * Manager of the Add-on for a `ManagerMayManage` kind; refusals are `PhisSecretInstanceError` codes with
 * fixed text (`400 invalid`, `403 forbidden`). The body is never logged. `Cache-Control: no-store`.
 */
export async function POST(request: NextRequest) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  return answerPhisSecretInstanceRoute(context.site.id, async () => createPhisSecretInstanceWithDb(
    getPool(),
    phisSecretInstanceScopeOf(context),
    requirePhiSecretKeyring(),
    await readPhisSecretInstanceBody(request),
  ), 201);
}
