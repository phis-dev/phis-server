import { NextResponse } from "next/server";

import { getSiteRuntimeConfig } from "@/db/sites";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import {
  PHI_AUTH_PROVIDER_CATALOG,
  listSerializedAuthInstallations,
} from "@/lib/site-auth/installation-catalog";
import { createJsonResponse } from "@/lib/api-response";

export const dynamic = "force-dynamic";

/**
 * Internal read of the Site's provider installations for server-side composition. Secrets never
 * leave the store; the payload carries only the configured/missing status. Mutations stay on the
 * session-guarded /api/v1/auth/admin/installations endpoints.
 */
export async function GET(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;
  const runtime = await getSiteRuntimeConfig(site.id);
  if (!runtime) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

  return createJsonResponse(request, {
    installations: await listSerializedAuthInstallations(site.id, runtime.publicUrl),
    providerCatalog: PHI_AUTH_PROVIDER_CATALOG,
  });
}
