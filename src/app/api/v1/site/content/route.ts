import { NextRequest } from "next/server";

import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { normalizeLocale } from "@/lib/locale";
import { handleSiteWidgetContentRead } from "@/lib/site-content-route";

/*
 * The bound content of Widgets by instance, for a Site process rendering a preset tree (CONTENT.md). A
 * Page or Area with a Site override answers its content with its tree; a preset tree never reaches
 * phi-server, so its Widgets' content is asked for here.
 */
export async function GET(request: NextRequest) {
  const { site, error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const url = new URL(request.url);
  const rawLocale = url.searchParams.get("locale") ?? request.headers.get("x-locale");
  return handleSiteWidgetContentRead(request, site, rawLocale?.trim() ? normalizeLocale(rawLocale) : null);
}
