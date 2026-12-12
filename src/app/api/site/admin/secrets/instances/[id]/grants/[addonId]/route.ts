import { NextRequest } from "next/server";

import { grantPhisSecretInstanceWithDb, revokePhisSecretInstanceGrantWithDb } from "@/db/server-secret-instances.mts";
import { getPool } from "@/lib/db";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { answerPhisSecretInstanceRoute, phisSecretInstanceScopeOf } from "@/lib/secrets/instance-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; addonId: string }> };

/**
 * Grants the instance to another Add-on (`PhisSecretInstanceGrantV1`): the Site Admin only, for a
 * `Shareable` kind, to an Add-on enabled on this Site that declares the use in `secretUses`. Granting again
 * answers the grant unchanged. The Add-on id is one percent-encoded path segment. `Cache-Control: no-store`.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const { id, addonId } = await params;
  return answerPhisSecretInstanceRoute(context.site.id, async () =>
    grantPhisSecretInstanceWithDb(getPool(), phisSecretInstanceScopeOf(context), id, addonId));
}

/**
 * Ends a grant: `{ revoked }`, false where there was none. The grantee's next read answers `missing`. The
 * Site Admin only. `Cache-Control: no-store`.
 */
export async function DELETE(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const { id, addonId } = await params;
  return answerPhisSecretInstanceRoute(context.site.id, async () =>
    revokePhisSecretInstanceGrantWithDb(getPool(), phisSecretInstanceScopeOf(context), id, addonId));
}
