import { NextResponse } from "next/server";

import { getSiteRuntimeConfig } from "@/db/sites";
import { getSiteConfigBySiteId } from "@/db/site-config";
import { createJsonResponse } from "@/lib/api-response";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";

export const dynamic = "force-dynamic";

/**
 * Internal read of the Site's Admin settings surface for server-side composition (the Admin
 * Settings General page loads its Form initial values here). Mutations stay on the
 * session-guarded /api/site/admin/settings route; this endpoint is internal-token read-only.
 */
export async function GET(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const [runtime, config] = await Promise.all([
    getSiteRuntimeConfig(site.id),
    getSiteConfigBySiteId(site.id),
  ]);
  if (!runtime || !config) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

  return createJsonResponse(request, {
    settings: {
      key: site.key,
      name: runtime.name,
      hostname: runtime.hostname,
      publicBaseUrl: config.publicBaseUrl,
      supportEmail: config.supportEmail,
      mailFrom: config.mailFrom,
      mailFromName: config.mailFromName,
      contactRecipient: config.contactRecipient,
    },
  });
}
