import { NextRequest } from "next/server";

import { deletePhisSecretInstanceWithDb, replacePhisSecretInstanceWithDb } from "@/db/server-secret-instances.mts";
import { getPool } from "@/lib/db";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import {
  answerPhisSecretInstanceRoute,
  phisSecretInstanceScopeOf,
  readPhisSecretInstanceBody,
} from "@/lib/secrets/instance-routes";
import { requirePhiSecretKeyring } from "@/lib/secrets/resolver";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Replaces the whole set of a secret instance (`PhisSecretInstanceReplaceRequest`: `fields` with every field
 * of the kind, an optional one left empty is cleared, and an optional `label`), raises `version` and answers
 * its `PhisSecretInstanceInfo`. Who may create it may replace it; a withdrawn instance answers `409
 * conflict`, an id the caller cannot see `404 not_found`. The body is never logged. `Cache-Control: no-store`.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const { id } = await params;
  return answerPhisSecretInstanceRoute(context.site.id, async () => replacePhisSecretInstanceWithDb(
    getPool(),
    phisSecretInstanceScopeOf(context),
    requirePhiSecretKeyring(),
    id,
    await readPhisSecretInstanceBody(request),
  ));
}

/**
 * Deletes a secret instance, its values and its grants: `{ deleted: true, id }`. The Site Admin only; an
 * instance an Add-on says it uses (`boundLabel`) answers `409 conflict` -- withdraw it instead. The audit
 * trail stays. `Cache-Control: no-store`.
 */
export async function DELETE(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const { id } = await params;
  return answerPhisSecretInstanceRoute(context.site.id, async () =>
    deletePhisSecretInstanceWithDb(getPool(), phisSecretInstanceScopeOf(context), id));
}
