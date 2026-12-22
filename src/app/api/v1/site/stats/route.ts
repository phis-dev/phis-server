
import { countUserAccountsForSite } from "@/db/user-accounts";
import { createJsonResponse } from "@/lib/api-response";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";

export async function GET(request: Request) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  return createJsonResponse(request, {
    stats: {
      userCount: await countUserAccountsForSite(site.id),
    },
  });
}
