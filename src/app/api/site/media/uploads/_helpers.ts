import { NextResponse, type NextRequest } from "next/server";

import { getMediaUploadSessionByToken } from "@/db/media";
import { getSessionFromRequest } from "@/db/user-sessions";
import { requireMediaSpaceWriteContext } from "@/lib/guards/site-media-api";
import { PhiMediaUploadPurpose } from "@/lib/media-upload-sessions";
import { resolveSiteFromHeaders } from "@/lib/site-context";

export function nextMediaError(
  error: string,
  message: string,
  status = 400,
  extra?: Record<string, unknown>,
) {
  return NextResponse.json(
    {
      error,
      message,
      ...(extra ?? {}),
    },
    { status },
  );
}

/**
 * The staged session a request may deliver or report a body for, with its Site and actor, or the refusal
 * to answer with.
 *
 * Who may is not always the Media permission system that answers. An upload into an Add-on Space was
 * already authorised where it was asked for: `assets:v1` put it to the Add-on's own row authority, which
 * is what governs a file hanging off that row, and the Media Space write check would answer no to
 * everyone. What still holds for both is the session's own actor: the reservation names who it was made
 * for, and only they may redeem it.
 */
export async function requirePhiMediaUploadSession(request: NextRequest, token: string) {
  const session = await getMediaUploadSessionByToken(token);
  // The Media branch's guard already read the session; only the Add-on branch, which has no guard
  // of that kind, reads it below.
  const actor = session?.purpose === PhiMediaUploadPurpose.AddonAsset
    ? { site: await resolveSiteFromHeaders(request.headers), session: undefined }
    : await (async () => {
        const context = await requireMediaSpaceWriteContext(request, async () => session?.spaceId ?? null);
        return context.error ? { site: null, session: null } : { site: context.site, session: context.session };
      })();
  const site = actor.site;
  // The same answer whichever branch declined, because the two together are what a caller would
  // otherwise use these routes to tell apart.
  const notFound = () => ({ response: nextMediaError("upload_session_not_found", "Upload session not found.", 404) });
  if (!site || !session || session.siteId !== site.id) {
    return notFound();
  }
  const authSession = actor.session === undefined ? await getSessionFromRequest(request, site.id) : actor.session;
  if (!authSession) {
    return { response: nextMediaError("authentication_required", "Authentication required.", 401) };
  }
  if (session.actorUserId !== authSession.userId) {
    return notFound();
  }
  return { response: null, site, session, userId: authSession.userId };
}
