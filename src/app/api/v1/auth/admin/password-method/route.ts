import { NextRequest, NextResponse } from "next/server";

import { listSiteAuthMethods, upsertSiteAuthMethod } from "@/db/site-auth";
import {
  buildAuthAdminSectionSettings,
  requireAuthAdminSectionWrite,
  updateSiteAuthPolicySections,
} from "@/lib/site-auth/admin-sections";
import { isPhiIntegerInRange, PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE } from "@/lib/site-auth/contracts";
import { siteWouldRetainPrimaryLogin } from "@/lib/site-auth/installation-catalog";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * Flat section endpoint for the password: `{ enabled, sortOrder, minLength }`, the primary login method and
 * the shortest password the Site takes (10 to 64). The method's presentation carries over unchanged.
 */
export async function PATCH(request: NextRequest) {
  const guarded = await requireAuthAdminSectionWrite(request, "Invalid password method payload.");
  if (!guarded.ok) {
    return guarded.response;
  }
  const { context, body } = guarded;
  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean." }, { status: 400 });
  }
  if (!isPhiIntegerInRange(body.minLength, PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE)) {
    const { min, max } = PHI_AUTH_PASSWORD_MIN_LENGTH_RANGE;
    return NextResponse.json({ error: `minLength must be an integer from ${min} to ${max}.` }, { status: 400 });
  }
  const sortOrder = body.sortOrder == null ? 0 : body.sortOrder;
  if (!Number.isSafeInteger(sortOrder)) {
    return NextResponse.json({ error: "sortOrder must be an integer." }, { status: 400 });
  }

  const current = (await listSiteAuthMethods(context.siteId)).find(
    (method) => method.methodKey === "password" && method.stage === "primary",
  );
  if (!body.enabled && current?.enabled) {
    const retains = await siteWouldRetainPrimaryLogin(context.siteId, { disablePasswordMethod: true });
    if (!retains) {
      return NextResponse.json(
        { error: "This change would leave the site without any enabled login method." },
        { status: 409 },
      );
    }
  }
  await upsertSiteAuthMethod({
    siteId: context.siteId,
    methodKey: "password",
    stage: "primary",
    providerInstallationKey: null,
    enabled: body.enabled,
    sortOrder: sortOrder as number,
    presentation: current?.presentation ?? {},
  });
  await updateSiteAuthPolicySections(context.siteId, { passwordPolicy: { minLength: body.minLength } });
  logRuntimeEvent("info", "auth.admin.password-method.updated", {
    siteKey: context.siteKey,
    userId: context.userId,
    method: request.method,
    path: request.nextUrl.pathname,
  });

  const settings = await buildAuthAdminSectionSettings(context.siteId);
  return NextResponse.json({ passwordMethod: settings.passwordMethod });
}
