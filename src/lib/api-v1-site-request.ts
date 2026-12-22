import "server-only";

import { NextResponse } from "next/server";

import { guardApiV1 } from "@/lib/api-v1-guard";
import { resolveSiteFromHeaders } from "@/lib/site-context";

/**
 * How a Site runtime's own route under `/api/v1` starts: the guard of token class `site`, then the Site
 * the request names. `error` is the refusal to answer with.
 */
export async function requirePhisSiteRequest(request: Request) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) {
    return { site: null, error: guardError };
  }
  const site = await resolveSiteFromHeaders(request.headers);
  if (!site) {
    return { site: null, error: NextResponse.json({ error: "Site not found." }, { status: 404 }) };
  }
  return { site, error: null };
}
