import "server-only";

import { isIP } from "node:net";

import { NextResponse, type NextRequest } from "next/server";
import type { PhiMemberTokenRefusal } from "@phis/contracts/member-token";
import { PHIS_MEMBER_TOKEN_HEADER } from "@phis/contracts/http";

import { getPhiMemberTokenActor, type PhiMemberTokenActor } from "@/db/site-request-actor";
import { notePhiMemberTokenUseWithDb } from "@/db/user-site-tokens.mts";
import { getPhisConfigSync } from "@/lib/config";
import { getPool } from "@/lib/db";
import { readPhiClientIp } from "@/lib/helpers/request";
import { logRuntimeEvent } from "@/lib/log";
import { notePhiLogVia } from "@/lib/log-via";
import { resolvePhiMemberTokenRoute } from "@/lib/member-token/routes";
import { parsePhiMemberToken } from "@/lib/member-token/token";
import { checkRateLimit } from "@/lib/rate-limit";

/** Requests one token may make in a minute. */
export const PHI_MEMBER_TOKEN_REQUESTS_PER_MINUTE = 600;
/** How stale `last_used_at` may get before a request writes it again, as a session's `last_seen_at`. */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export function phiMemberTokenRefusal(body: PhiMemberTokenRefusal, status: number) {
  return NextResponse.json(body, { status });
}

export function phiMemberTokenRouteRefusal() {
  return phiMemberTokenRefusal({ error: "No member token opens this route.", code: "member_token_route" }, 403);
}

const INVALID = () => phiMemberTokenRefusal({ error: "Invalid member token.", code: "member_token_invalid" }, 401);

/**
 * Who a request with a member token acts as, or the refusal: the route and the Site's key were asked by the
 * guard (`guardApiV1`), the token itself and its scope are asked here. The role and level checks of the
 * route run after this, on the member's own rights. A member who holds no Core role any more is refused on
 * every route but the token's own, whatever a route would allow a customer.
 */
export async function resolvePhiMemberTokenRequest(
  request: NextRequest,
  site: { id: number; key: string },
): Promise<{ actor: PhiMemberTokenActor; response: null } | { actor: null; response: NextResponse }> {
  const refuse = (response: NextResponse) => ({ actor: null, response });
  const path = new URL(request.url).pathname;
  const route = resolvePhiMemberTokenRoute(request.method, path);
  if (!route) return refuse(phiMemberTokenRouteRefusal());

  const logRefusal = (reason: string, userId: number | null = null) => {
    logRuntimeEvent("warn", "auth.member_token.refused", {
      siteKey: site.key,
      userId,
      method: request.method,
      path,
      meta: { reason },
    });
  };
  const parsed = parsePhiMemberToken(request.headers.get(PHIS_MEMBER_TOKEN_HEADER)?.trim() ?? "");
  if (!parsed) return refuse(INVALID());
  const found = await getPhiMemberTokenActor(parsed, site.id);
  if (!found.ok) {
    logRefusal(found.reason);
    return refuse(found.reason === "expired"
      ? phiMemberTokenRefusal({ error: "The member token has expired.", code: "member_token_expired" }, 401)
      : INVALID());
  }
  const { actor } = found;
  notePhiLogVia(`member-token:${actor.token.id}`);

  if (getPhisConfigSync().api?.disableRateLimit !== true) {
    const retryAfter = await checkRateLimit(`member-token:${actor.token.id}`, PHI_MEMBER_TOKEN_REQUESTS_PER_MINUTE);
    if (retryAfter !== null) {
      return refuse(NextResponse.json(
        { error: "Too many requests." },
        { status: 429, headers: { "Retry-After": String(retryAfter) } },
      ));
    }
  }
  if ((actor.token.scopeFlags & route.scopeFlags) !== route.scopeFlags) {
    logRefusal("scope", actor.session.userId);
    return refuse(phiMemberTokenRefusal(
      { error: "The member token's scope does not cover this.", code: "member_token_scope", neededScopeFlags: route.scopeFlags },
      403,
    ));
  }
  if (actor.coreRoleFlags === 0 && route.scopeFlags !== 0) {
    logRefusal("no_core_role", actor.session.userId);
    return refuse(NextResponse.json({ error: "Site staff required." }, { status: 403 }));
  }

  const lastUsed = actor.token.lastUsedAt;
  if (!lastUsed || Date.now() - new Date(lastUsed).getTime() >= TOUCH_INTERVAL_MS) {
    const address = readPhiClientIp(request);
    await notePhiMemberTokenUseWithDb(getPool(), {
      id: actor.token.id,
      address: address && isIP(address) ? address : null,
    });
  }
  return { actor, response: null };
}
