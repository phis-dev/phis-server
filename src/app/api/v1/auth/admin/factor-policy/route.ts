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
import { PHI_AUTH_FACTOR_AUDIENCE, type PhiAuthFactorAudienceKey } from "@/lib/site-auth/contracts";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * Flat section endpoint for the second-factor policy: `{ required, audience, graceUntil, recoveryCodes }`.
 * `recoveryCodes` says whether recovery codes are issued and accepted. `audience`
 * names whom it asks, `"staff"` (an account with a Core role) and `"customers"` (one without); a
 * requirement needs at least one. Without `graceUntil` it binds from each person's next sign-in; with
 * one, a sign-in without the second factor stays possible until then, and from then on every sign-in and
 * every running session needs it -- a deadline already passed asks it at once. A required second factor
 * is met by an authenticator app or a passkey. Requiring it switches the authenticator app on as a second
 * factor, so every person can enroll one whatever device they have; passkeys follow their own section
 * (`admin/passkey-method`). Answers `{ factorPolicy }`.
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
  if (!Array.isArray(body.audience) || body.audience.some((key) => !Object.hasOwn(PHI_AUTH_FACTOR_AUDIENCE, key))) {
    return NextResponse.json({ error: "audience must be a list of \"staff\" and \"customers\"." }, { status: 400 });
  }
  const audienceFlags = (body.audience as PhiAuthFactorAudienceKey[])
    .reduce((flags, key) => flags | PHI_AUTH_FACTOR_AUDIENCE[key], 0);
  if (body.required && audienceFlags === 0) {
    return NextResponse.json({ error: "A required second factor needs an audience." }, { status: 400 });
  }
  if (typeof body.recoveryCodes !== "boolean") {
    return NextResponse.json({ error: "recoveryCodes must be a boolean." }, { status: 400 });
  }
  if (body.graceUntil !== null && typeof body.graceUntil !== "string") {
    return NextResponse.json({ error: "graceUntil must be an instant or null." }, { status: 400 });
  }

  let factorPolicy;
  try {
    factorPolicy = parseSiteAuthFactorPolicy({
      requirement: body.required ? "second-factor" : null,
      graceUntil: body.graceUntil,
      audienceFlags,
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
  await updateSiteAuthPolicySections(context.siteId, {
    factorPolicy,
    recoveryPolicy: { recoveryCodes: body.recoveryCodes },
  });
  logRuntimeEvent("info", "auth.admin.factor-policy.updated", {
    siteKey: context.siteKey,
    userId: context.userId,
    method: request.method,
    path: request.nextUrl.pathname,
  });

  const settings = await buildAuthAdminSectionSettings(context.siteId);
  return NextResponse.json({ factorPolicy: settings.factorPolicy });
}
