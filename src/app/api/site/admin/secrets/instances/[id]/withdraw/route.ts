import { NextRequest } from "next/server";

import { withdrawPhisSecretInstanceWithDb } from "@/db/server-secret-instances.mts";
import { getPool } from "@/lib/db";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { answerPhisSecretInstanceRoute, phisSecretInstanceScopeOf } from "@/lib/secrets/instance-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Withdraws a secret instance: its values and public fields are deleted, the row stays, and the Add-on's
 * next read answers `withdrawn`. Answers its `PhisSecretInstanceInfo`; a second withdraw changes nothing.
 * Who may create it may withdraw it. `Cache-Control: no-store`.
 */
export async function POST(request: NextRequest, { params }: Params) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) return error;
  const { id } = await params;
  return answerPhisSecretInstanceRoute(context.site.id, async () =>
    withdrawPhisSecretInstanceWithDb(getPool(), phisSecretInstanceScopeOf(context), id));
}
