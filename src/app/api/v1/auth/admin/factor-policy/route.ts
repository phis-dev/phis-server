import { NextRequest, NextResponse } from "next/server";

import {
  listSiteAuthMethods,
  parseSiteAuthFactorPolicy,
  upsertSiteAuthMethod,
} from "@/db/site-auth";
import {
  buildAuthAdminSectionSettings,
  requireAuthAdminSectionWrite,
  updateSiteAuthPolicySections,
} from "@/lib/site-auth/admin-sections";
import { buildPhiBaseRoleFlags } from "@/lib/constants/phi-base-roles";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * Flat section endpoint for the second-factor policy: `{ required, roles, enforcement, graceUntil }`.
 * A required second factor is met by an authenticator app or a passkey. Requiring it switches the
 * authenticator app on as a second factor, so every person can enroll one whatever device they have;
 * passkeys follow their own section (`admin/passkey-method`). Answers `{ factorPolicy }`.
 */
export async function PATCH(request: NextRequest) {
  const guarded = await requireAuthAdminSectionWrite(request, "Invalid factor policy payload.");
  if (!guarded.ok) {
    return guarded.response;
  }
  const { context, body } = guarded;
  if (typeof body.required !== "boolean") {
    return NextResponse.json({ error: "required must be a boolean." }, { status: 400 });
  }
  const roles = body.roles == null ? [] : body.roles;
  if (!Array.isArray(roles) || roles.some((role) => typeof role !== "string")) {
    return NextResponse.json({ error: "roles must be a list of role keys." }, { status: 400 });
  }
  const roleFlags = buildPhiBaseRoleFlags(roles as string[]);
  if (roleFlags === null) {
    return NextResponse.json({ error: "roles contains an unknown role key." }, { status: 400 });
  }

  let factorPolicy;
  try {
    factorPolicy = parseSiteAuthFactorPolicy({
      requirement: body.required ? "second-factor" : null,
      enforcement: body.enforcement ?? "next-login",
      graceUntil: body.enforcement === "grace" ? body.graceUntil ?? null : null,
      roleFlags,
    });
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : "Invalid factor policy.";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const currentTotp = (await listSiteAuthMethods(context.siteId)).find(
    (method) => method.methodKey === "totp" && method.stage === "second-factor",
  );
  await upsertSiteAuthMethod({
    siteId: context.siteId,
    methodKey: "totp",
    stage: "second-factor",
    providerInstallationKey: null,
    enabled: body.required || currentTotp?.enabled === true,
    sortOrder: currentTotp?.sortOrder ?? 10,
    presentation: currentTotp?.presentation ?? { label: "Authenticator app" },
  });
  await updateSiteAuthPolicySections(context.siteId, { factorPolicy });
  logRuntimeEvent("info", "auth.admin.factor-policy.updated", {
    siteKey: context.siteKey,
    userId: context.userId,
    method: request.method,
    path: request.nextUrl.pathname,
  });

  const settings = await buildAuthAdminSectionSettings(context.siteId);
  return NextResponse.json({ factorPolicy: settings.factorPolicy });
}
