import "server-only";

import { NextResponse, type NextRequest } from "next/server";

import { getSessionFromRequest } from "@/db/user-sessions";
import { guardApiV1 } from "@/lib/api-v1-guard";
import { verifyCsrfRequest } from "@/lib/auth";
import { requireSiteFromExplicitKeyRequest } from "@/lib/site-context";

/**
 * How a route under `/api/v1/auth` starts: the guard of token class `site`, the Site the request names,
 * and for a write (anything but GET and HEAD) the CSRF token. `error` is the refusal to answer with.
 */
export async function requirePhisAuthRequest(request: NextRequest) {
  const guardError = await guardApiV1(request, { token: "site" });
  if (guardError) {
    return { site: null, error: guardError };
  }
  const context = await requireSiteFromExplicitKeyRequest(request);
  if (context.error || !context.site) {
    return { site: null, error: context.error };
  }
  if (request.method !== "GET" && request.method !== "HEAD" && !verifyCsrfRequest(request)) {
    return { site: null, error: NextResponse.json({ error: "Invalid CSRF token." }, { status: 403 }) };
  }
  return { site: context.site, error: null };
}

/**
 * `requirePhisAuthRequest` and then a session of that Site. Without options only a complete session
 * passes; a route that takes a waiting sign-in says so and checks the state itself.
 */
export async function requirePhisAuthSession(
  request: NextRequest,
  options?: Parameters<typeof getSessionFromRequest>[2],
) {
  const { site, error } = await requirePhisAuthRequest(request);
  if (error) {
    return { site: null, session: null, error };
  }
  const session = await getSessionFromRequest(request, site.id, options);
  if (!session) {
    return {
      site: null,
      session: null,
      error: NextResponse.json({ error: "Authentication required." }, { status: 401 }),
    };
  }
  return { site, session, error: null };
}
