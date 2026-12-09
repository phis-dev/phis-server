import { NextRequest, NextResponse } from "next/server";

import { listSiteAuthMethods, upsertSiteAuthMethod } from "@/db/site-auth";
import {
  buildAuthAdminSectionSettings,
  requireAuthAdminSectionWrite,
} from "@/lib/site-auth/admin-sections";
import { PHI_CORE_AUTH_METHODS } from "@/lib/site-auth/contracts";
import { logRuntimeEvent } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * Flat section endpoint for passkeys: `{ signIn: boolean, secondFactor: boolean }`. `signIn` offers
 * passwordless sign-in with a passkey (the `primary` stage, listed in the public manifest); `secondFactor`
 * lets a passkey answer the second-factor challenge after a password or provider sign-in. People may
 * register passkeys in their profile while either is on. Answers `{ passkeyMethod }`.
 */
export async function PATCH(request: NextRequest) {
  const guarded = await requireAuthAdminSectionWrite(request, "Invalid passkey method payload.");
  if (!guarded.ok) {
    return guarded.response;
  }
  const { context, body } = guarded;
  if (typeof body.signIn !== "boolean" || typeof body.secondFactor !== "boolean") {
    return NextResponse.json({ error: "signIn and secondFactor must be booleans." }, { status: 400 });
  }
  const methods = await listSiteAuthMethods(context.siteId);
  for (const [stage, enabled, sortOrder] of [
    ["primary", body.signIn, 20],
    ["second-factor", body.secondFactor, 20],
  ] as const) {
    const current = methods.find((method) => method.methodKey === "passkey" && method.stage === stage);
    await upsertSiteAuthMethod({
      siteId: context.siteId,
      methodKey: "passkey",
      stage,
      providerInstallationKey: null,
      enabled,
      sortOrder: current?.sortOrder ?? sortOrder,
      presentation: current?.presentation ?? { label: PHI_CORE_AUTH_METHODS.passkey.label },
    });
  }
  logRuntimeEvent("info", "auth.admin.passkey-method.updated", {
    siteKey: context.siteKey,
    userId: context.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { signIn: body.signIn, secondFactor: body.secondFactor },
  });

  const settings = await buildAuthAdminSectionSettings(context.siteId);
  return NextResponse.json({ passkeyMethod: settings.passkeyMethod });
}
