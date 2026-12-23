import "server-only";

import { NextResponse } from "next/server";

import {
  getSiteAuthPolicy,
  listAuthProviderInstallations,
  listSiteAuthMethods,
  upsertAuthProviderInstallation,
  upsertSiteAuthMethod,
} from "@/db/site-auth";
import { getSiteRuntimeConfig } from "@/db/sites";
import { listSerializedAuthInstallations } from "@/lib/site-auth/installation-catalog";
import { patchPhiAuthInstallation, type PhiAuthInstallationStore } from "@/lib/site-auth/installation-write";
import type { AuthAdminSectionContext } from "@/lib/site-auth/admin-sections";
import { hasSiteAuthSecrets, writeSiteAuthSecret } from "@/lib/site-auth/secret-store";

export function siteAuthInstallationStore(siteId: number): PhiAuthInstallationStore {
  return {
    listInstallations: () => listAuthProviderInstallations(siteId),
    listMethods: () => listSiteAuthMethods(siteId, "primary"),
    allowedCallbackOrigins: async () => (await getSiteAuthPolicy(siteId))?.allowedCallbackOrigins ?? [],
    configuredSecrets: hasSiteAuthSecrets,
    writeSecret: (reference, value) => writeSiteAuthSecret(reference, value, siteId),
    upsertInstallation: upsertAuthProviderInstallation,
    upsertMethod: upsertSiteAuthMethod,
  };
}

/**
 * Shared update surface for one installation: the URL-addressed PATCH route and the
 * collection-level PATCH (installation key in the body, used by the Form relay whose upstream
 * path is static) both apply exactly this logic.
 */
export async function applyAuthInstallationPatch(
  context: AuthAdminSectionContext,
  installationKey: string,
  body: Record<string, unknown>,
): Promise<NextResponse> {
  const sitePublicUrl = (await getSiteRuntimeConfig(context.siteId))?.publicUrl;
  if (!sitePublicUrl) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }
  const result = await patchPhiAuthInstallation(siteAuthInstallationStore(context.siteId), context, installationKey, body);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  const installations = await listSerializedAuthInstallations(context.siteId, sitePublicUrl);
  return NextResponse.json({
    installation: installations.find((entry) => entry.installationKey === installationKey) ?? null,
  });
}
