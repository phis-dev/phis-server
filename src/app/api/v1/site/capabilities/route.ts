import type { NextRequest } from "next/server";

import { buildPhisCapabilitySnapshot } from "@/lib/addons/capability-snapshot";
import { createJsonResponse } from "@/lib/api-response";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";

export async function GET(request: NextRequest) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  return createJsonResponse(
    request,
    {
      siteKey: site.key,
      ...(await buildPhisCapabilitySnapshot(site.id)),
    },
    {
      cacheControl: "private, no-store",
    },
  );
}
