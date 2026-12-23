import { NextRequest, NextResponse } from "next/server";

import { getSiteRuntimeConfig } from "@/db/sites";
import {
  PHI_AUTH_PROVIDER_CATALOG,
  listSerializedAuthInstallations,
  normalizeAuthInstallationKey,
} from "@/lib/site-auth/installation-catalog";
import { applyAuthInstallationPatch, siteAuthInstallationStore } from "@/lib/site-auth/admin-installations";
import { createPhiAuthInstallation } from "@/lib/site-auth/installation-write";
import {
  requireAuthAdminSectionContext,
  requireAuthAdminSectionReadContext,
  requireAuthAdminSectionWrite,
} from "@/lib/site-auth/admin-sections";
import { logRuntimeEvent } from "@/lib/log";
import { requireJsonObjectBody } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

async function resolveSitePublicUrl(siteId: number) {
  return (await getSiteRuntimeConfig(siteId))?.publicUrl ?? null;
}

export async function GET(request: NextRequest) {
  const { context, error } = await requireAuthAdminSectionReadContext(request);
  if (error || !context) {
    return error ?? NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const sitePublicUrl = await resolveSitePublicUrl(context.siteId);
  if (!sitePublicUrl) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }
  return NextResponse.json({
    installations: await listSerializedAuthInstallations(context.siteId, sitePublicUrl),
    providerCatalog: PHI_AUTH_PROVIDER_CATALOG,
  });
}

export async function POST(request: NextRequest) {
  const { context, error } = await requireAuthAdminSectionContext(request);
  if (error || !context) {
    return error ?? NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  const sitePublicUrl = await resolveSitePublicUrl(context.siteId);
  if (!sitePublicUrl) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

  const parsedBody = await requireJsonObjectBody(request, "Invalid installation payload.");
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  const { body } = parsedBody;
  const result = await createPhiAuthInstallation(siteAuthInstallationStore(context.siteId), context, body);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  const { installationKey, providerKey } = result;
  logRuntimeEvent("info", "auth.admin.installation.created", {
    siteKey: context.siteKey,
    userId: context.userId,
    method: request.method,
    path: request.nextUrl.pathname,
    meta: { installationKey, providerKey },
  });

  const installations = await listSerializedAuthInstallations(context.siteId, sitePublicUrl);
  return NextResponse.json({
    installation: installations.find((entry) => entry.installationKey === installationKey) ?? null,
  }, { status: 201 });
}

/**
 * Collection-level update used by the descriptor Form relay (its upstream path is static): the
 * installation key travels in the body; the applied logic is identical to the URL-addressed
 * PATCH route.
 */
export async function PATCH(request: NextRequest) {
  const guarded = await requireAuthAdminSectionWrite(request, "Invalid installation payload.");
  if (!guarded.ok) {
    return guarded.response;
  }
  const { context, body } = guarded;
  const installationKey = normalizeAuthInstallationKey(body.installationKey);
  if (!installationKey) {
    return NextResponse.json({ error: "Unknown installation." }, { status: 404 });
  }
  const response = await applyAuthInstallationPatch(context, installationKey, body);
  if (response.ok) {
    logRuntimeEvent("info", "auth.admin.installation.updated", {
      siteKey: context.siteKey,
      userId: context.userId,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: { installationKey },
    });
  }
  return response;
}
