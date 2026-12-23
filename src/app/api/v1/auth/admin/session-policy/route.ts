import { NextRequest, NextResponse } from "next/server";

import {
  buildAuthAdminSectionSettings,
  requireAuthAdminSectionWrite,
  updateSiteAuthPolicySections,
} from "@/lib/site-auth/admin-sections";
import { isPhiIntegerInRange, PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE } from "@/lib/site-auth/contracts";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * Flat section endpoint for sessions: `{ lifetimeDays }`, how many days a sign-in lasts (1 to 90). It holds
 * for sign-ins from then on; sessions already running keep their end. Answers `{ sessionPolicy }`.
 */
export async function PATCH(request: NextRequest) {
  const guarded = await requireAuthAdminSectionWrite(request, "Invalid session policy payload.");
  if (!guarded.ok) {
    return guarded.response;
  }
  const { context, body } = guarded;
  if (!isPhiIntegerInRange(body.lifetimeDays, PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE)) {
    const { min, max } = PHI_AUTH_SESSION_LIFETIME_DAYS_RANGE;
    return NextResponse.json({ error: `lifetimeDays must be an integer from ${min} to ${max}.` }, { status: 400 });
  }

  await updateSiteAuthPolicySections(context.siteId, { sessionPolicy: { lifetimeDays: body.lifetimeDays } });
  logRuntimeEvent("info", "auth.admin.session-policy.updated", {
    siteKey: context.siteKey,
    userId: context.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { lifetimeDays: body.lifetimeDays },
  });

  const settings = await buildAuthAdminSectionSettings(context.siteId);
  return NextResponse.json({ sessionPolicy: settings.sessionPolicy });
}
