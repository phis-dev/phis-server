
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { buildAuthAdminSectionSettings } from "@/lib/site-auth/admin-sections";
import { createJsonResponse } from "@/lib/api-response";

export const dynamic = "force-dynamic";

/**
 * Internal read of the Auth Admin section values for server-side composition (the Admin
 * Authentication Settings page loads its Form initial values here). Contains no provider
 * installations and no secrets; mutations stay on the session-guarded section endpoints.
 */
export async function GET(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  return createJsonResponse(request, {
    auth: await buildAuthAdminSectionSettings(site.id),
  });
}
