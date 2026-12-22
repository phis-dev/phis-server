import { NextRequest, NextResponse } from "next/server";

import { getSiteThemeRevisionReview, normalizeSiteThemeScopeKey } from "@/db/site-theme";
import { createJsonResponse } from "@/lib/api-response";
import { requirePhisSiteRequest } from "@/lib/api-v1-site-request";
import { requireSiteCmsPreviewApiContext } from "@/lib/guards/site-admin-api";
import { readSiteCmsRevisionId } from "@/lib/helpers/site-cms-route";

export async function GET(request: NextRequest) {
  const { error } = await requirePhisSiteRequest(request);
  if (error) return error;

  const url = new URL(request.url);
  const key = normalizeSiteThemeScopeKey(url.searchParams.get("key"));
  const revisionValue = url.searchParams.get("revision");
  if (!revisionValue) {
    return NextResponse.json({ error: "revision is required." }, { status: 400 });
  }

  const revisionId = readSiteCmsRevisionId(revisionValue);
  if (revisionId == null) {
    return NextResponse.json({ error: "revision must be a positive integer." }, { status: 400 });
  }

  const { context, error: previewError } = await requireSiteCmsPreviewApiContext(request);
  if (previewError) {
    return previewError;
  }

  const review = await getSiteThemeRevisionReview(context.site.id, revisionId, { key });
  if (!review) {
    return NextResponse.json({ error: "Theme revision not found." }, { status: 404 });
  }

  return createJsonResponse(request, {
    key,
    revisionId,
    theme: review.theme,
  });
}
