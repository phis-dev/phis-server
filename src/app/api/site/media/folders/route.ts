import { NextRequest, NextResponse } from "next/server";

import { createMediaFolder, hasLockedMediaFolder, listMediaFolders } from "@/db/media";
import { clearSiteConfigCache } from "@/db/site-config";
import {
  readRequestedMediaSpaceId,
  requireMediaSpaceReadContext,
  requireMediaSpaceWriteContext,
} from "@/lib/guards/site-media-api";
import { resolveAuthorizedMediaSpace } from "@/db/media-spaces";
import { nextMediaRouteFailure, nextMediaSpaceError, serializeMediaSpace } from "@/lib/media-response";
import {
  normalizeNonNegativeInteger,
  normalizeString,
  parsePositiveInt,
  parseStrictPositiveInt,
} from "@/lib/helpers/request";
import { PhiMediaFolderFlags } from "@phis/contracts/media";

export const dynamic = "force-dynamic";

function normalizeFlags(value: FormDataEntryValue | null) {
  return normalizeNonNegativeInteger(normalizeString(value));
}

export async function GET(request: NextRequest) {
  let siteKey: string | null = null;
  const context = await requireMediaSpaceReadContext(request);
  if (context.error) {
    return context.error;
  }
  const { site, session, siteWide } = context;
  siteKey = site.key;

  try {
    const resolution = context.resolution ?? await resolveAuthorizedMediaSpace({
      siteId: site.id,
      siteWide,
      userId: session!.userId,
      requestedSpaceId: readRequestedMediaSpaceId(request),
    });
    if (!resolution.ok) return nextMediaSpaceError(resolution.reason);
    const { space, config: mediaConfig } = resolution;
    const folders = await listMediaFolders(site.id, space.id);
    return NextResponse.json({
      activeSpace: serializeMediaSpace(space, mediaConfig),
      folders,
    });
  } catch (error) {
    return nextMediaRouteFailure(request, error, {
      siteKey,
      event: "media.folders.list_failed",
      code: "media_folders_list_failed",
      message: "Media Folder list failed.",
    });
  }
}

export async function POST(request: NextRequest) {
  let siteKey: string | null = null;
  // Whoever may write into the named Space may add a Folder to it, with or without a Media role.
  const { site, session, siteWide, resolution: authorized, error } = await requireMediaSpaceWriteContext(
    request,
    async ({ site: ownSite, session: ownSession }) => {
      const requested = await resolveAuthorizedMediaSpace({
        siteId: ownSite.id,
        userId: ownSession.userId,
        requestedSpaceId: readRequestedMediaSpaceId(request),
        intent: "write",
      });
      return requested.ok ? requested : null;
    },
  );
  if (error) {
    return error;
  }
  siteKey = site.key;

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: "Invalid multipart payload." }, { status: 400 });
  }

  const name = normalizeString(formData.get("name"));
  if (!name) {
    return NextResponse.json({ error: "Missing Folder name." }, { status: 400 });
  }
  // Absent or empty creates the Folder at the root; a value that names no Folder is refused.
  const statedParentId = normalizeString(formData.get("parentId"));
  const parentId = statedParentId ? parseStrictPositiveInt(statedParentId) : null;
  if (statedParentId && parentId === null) {
    return NextResponse.json({ error: "Invalid parentId value." }, { status: 400 });
  }

  const flags = normalizeFlags(formData.get("flags")) ?? 0;
  // The lock is set and cleared by Media authority; a write into the Space alone does not reach it.
  if (authorized && (flags & PhiMediaFolderFlags.Locked) !== 0) {
    return nextMediaSpaceError("space_forbidden");
  }

  try {
    const resolution = authorized ?? await resolveAuthorizedMediaSpace({
      // A write is what brings a Group Space into existence.
      intent: "write",
      siteId: site.id,
      siteWide,
      userId: session!.userId,
      requestedSpaceId: readRequestedMediaSpaceId(request),
    });
    if (!resolution.ok) return nextMediaSpaceError(resolution.reason);
    const { space } = resolution;
    if (await hasLockedMediaFolder(site.id, space.id, [parentId])) {
      return NextResponse.json(
        { error: "media_folder_locked", message: "The Media Folder is locked." },
        { status: 409 },
      );
    }
    const folder = await createMediaFolder({
      siteId: site.id,
      spaceId: space.id,
      parentId,
      name,
      sortOrder: parsePositiveInt(formData.get("sortOrder")?.toString()) ?? 0,
      flags,
      createdByUserId: session!.userId,
    });

    clearSiteConfigCache(site.id);

    return NextResponse.json({
      folder,
    });
  } catch (error) {
    return nextMediaRouteFailure(request, error, {
      siteKey,
      event: "media.folders.create_failed",
      code: "media_folders_create_failed",
      message: "Media Folder create failed.",
      meta: {
        name,
      },
    });
  }
}
