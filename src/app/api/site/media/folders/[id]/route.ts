import { NextRequest, NextResponse } from "next/server";

import {
  deleteMediaFolderBySite,
  getMediaFolderBySiteAndId,
  hasLockedMediaFolder,
  hasLockedMediaFolderInBranch,
  listMediaFolderDescendantIds,
  updateMediaFolder,
} from "@/db/media";
import { PhiMediaFolderFlags } from "@phis/contracts/media";
import { clearSiteConfigCache } from "@/db/site-config";
import {
  canChangeMediaFolders,
  readRequestedMediaSpaceId,
  requireMediaSpaceReadContext,
  requireMediaSpaceWriteContext,
  type AuthorizedMediaSpaceResolution,
} from "@/lib/guards/site-media-api";
import { resolveAuthorizedMediaSpace } from "@/db/media-spaces";
import { nextMediaRouteFailure, nextMediaSpaceError } from "@/lib/media-response";
import { collectInstalledModuleMediaFolderReferences } from "@/lib/site-module-media-delete-guard";
import {
  normalizeNonNegativeInteger,
  normalizeString,
  parseStrictPositiveInt,
  requireJsonObjectBody,
} from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

/** The Folder a write names, in the Space the actor may write into, or the refusal to answer with. */
async function loadMediaFolderForWrite(
  request: NextRequest,
  actor: { siteId: number; siteWide: boolean; userId: number },
  folderId: number,
  authorized?: AuthorizedMediaSpaceResolution,
) {
  const resolution = authorized ?? await resolveAuthorizedMediaSpace({
    ...actor,
    // A write is what brings a Group Space into existence.
    intent: "write",
    requestedSpaceId: readRequestedMediaSpaceId(request),
  });
  if (!resolution.ok) return { response: nextMediaSpaceError(resolution.reason) };
  const folder = await getMediaFolderBySiteAndId(actor.siteId, resolution.space.id, folderId);
  if (!folder) {
    return { response: NextResponse.json({ error: "Media Folder not found." }, { status: 404 }) };
  }
  return { response: null, space: resolution.space, folder };
}

/**
 * Whoever may write into the named Space may rename and delete its Folders, with or without a Media role;
 * `canChangeMediaFolders` then asks who made the ones named.
 */
function requireMediaFolderWriteContext(request: NextRequest) {
  return requireMediaSpaceWriteContext(request, async ({ site, session }) => {
    const requested = await resolveAuthorizedMediaSpace({
      siteId: site.id,
      userId: session.userId,
      requestedSpaceId: readRequestedMediaSpaceId(request),
      intent: "write",
    });
    return requested.ok ? requested : null;
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> | { id: string } },
) {
  let siteKey: string | null = null;
  const context = await requireMediaSpaceReadContext(request);
  if (context.error) {
    return context.error;
  }
  const { site, session, siteWide } = context;
  siteKey = site.key;

  try {
    const resolvedParams = await Promise.resolve(params);
    const folderId = parseStrictPositiveInt(resolvedParams.id);
    if (!folderId) {
      return NextResponse.json({ error: "Missing Folder id." }, { status: 400 });
    }

    const resolution = context.resolution ?? await resolveAuthorizedMediaSpace({
      siteId: site.id,
      siteWide,
      userId: session!.userId,
      requestedSpaceId: readRequestedMediaSpaceId(request),
    });
    if (!resolution.ok) return nextMediaSpaceError(resolution.reason);
    const { space } = resolution;
    const folder = await getMediaFolderBySiteAndId(site.id, space.id, folderId);
    if (!folder) {
      return NextResponse.json({ error: "Media Folder not found." }, { status: 404 });
    }

    return NextResponse.json({
      folder,
    });
  } catch (error) {
    return nextMediaRouteFailure(request, error, {
      siteKey,
      event: "media.folder.read_failed",
      code: "media_folder_read_failed",
      message: "Media Folder read failed.",
    });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> | { id: string } },
) {
  let siteKey: string | null = null;
  const { site, session, siteWide, resolution: authorized, error } = await requireMediaFolderWriteContext(request);
  if (error) {
    return error;
  }
  siteKey = site.key;

  try {
    const resolvedParams = await Promise.resolve(params);
    const folderId = parseStrictPositiveInt(resolvedParams.id);
    if (!folderId) {
      return NextResponse.json({ error: "Missing Folder id." }, { status: 400 });
    }

    const parsedBody = await requireJsonObjectBody(request);
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const payload = parsedBody.body;

    if (Object.hasOwn(payload, "name") && !normalizeString(payload.name)) {
      return NextResponse.json({ error: "Folder name cannot be empty." }, { status: 400 });
    }

    const sortOrder = Object.hasOwn(payload, "sortOrder") ? normalizeNonNegativeInteger(payload.sortOrder) : undefined;
    const flags = Object.hasOwn(payload, "flags") ? normalizeNonNegativeInteger(payload.flags) : undefined;
    // `null` moves the Folder to the root; anything else has to name a Folder, not fall back to the root.
    const parentId = !Object.hasOwn(payload, "parentId")
      ? undefined
      : payload.parentId === null
        ? null
        : parseStrictPositiveInt(payload.parentId);
    if (Object.hasOwn(payload, "parentId") && payload.parentId !== null && parentId === null) {
      return NextResponse.json({ error: "Invalid parentId value." }, { status: 400 });
    }
    if (Object.hasOwn(payload, "sortOrder") && sortOrder === null) {
      return NextResponse.json({ error: "Invalid sortOrder value." }, { status: 400 });
    }
    if (Object.hasOwn(payload, "flags") && flags === null) {
      return NextResponse.json({ error: "Invalid flags value." }, { status: 400 });
    }

    const loaded = await loadMediaFolderForWrite(request, { siteId: site.id, siteWide, userId: session!.userId }, folderId, authorized);
    if (loaded.response) return loaded.response;
    const { space, folder } = loaded;

    if (!await canChangeMediaFolders({ siteId: site.id, siteWide, actorId: session!.userId, space, folderIds: [folderId] })) {
      return nextMediaSpaceError("space_forbidden");
    }

    // The lock is set and cleared by Media authority; a write into the Space alone does not reach it.
    if (authorized && flags != null && ((flags ^ folder.flags) & PhiMediaFolderFlags.Locked) !== 0) {
      return nextMediaSpaceError("space_forbidden");
    }

    /*
     * A locked Folder takes one change: its flags, which is how it is unlocked again. A Folder also
     * does not move into a locked Folder or out of one, because that changes what the locked one holds.
     */
    const changesMoreThanFlags = Object.hasOwn(payload, "name") ||
      Object.hasOwn(payload, "parentId") ||
      Object.hasOwn(payload, "sortOrder");
    const lockedSelf = (folder.flags & PhiMediaFolderFlags.Locked) !== 0 && changesMoreThanFlags;
    const lockedMove = parentId !== undefined && parentId !== folder.parentId &&
      await hasLockedMediaFolder(site.id, space.id, [parentId, folder.parentId]);
    if (lockedSelf || lockedMove) {
      return NextResponse.json(
        { error: "media_folder_locked", message: "The Media Folder is locked." },
        { status: 409 },
      );
    }

    const updated = await updateMediaFolder({
      siteId: site.id,
      spaceId: space.id,
      folderId,
      parentId,
      name: Object.hasOwn(payload, "name") ? normalizeString(payload.name) : undefined,
      sortOrder: sortOrder ?? undefined,
      flags: flags ?? undefined,
    });

    if (!updated) {
      return NextResponse.json({ error: "Media Folder not found." }, { status: 404 });
    }

    clearSiteConfigCache(site.id);

    return NextResponse.json({
      folder: updated,
    });
  } catch (error) {
    return nextMediaRouteFailure(request, error, {
      siteKey,
      event: "media.folder.update_failed",
      code: "media_folder_update_failed",
      message: "Media Folder update failed.",
    });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> | { id: string } },
) {
  let siteKey: string | null = null;
  const { site, session, siteWide, resolution: authorized, error } = await requireMediaFolderWriteContext(request);
  if (error) {
    return error;
  }
  siteKey = site.key;

  try {
    const resolvedParams = await Promise.resolve(params);
    const folderId = parseStrictPositiveInt(resolvedParams.id);
    if (!folderId) {
      return NextResponse.json({ error: "Missing Folder id." }, { status: 400 });
    }

    const loaded = await loadMediaFolderForWrite(request, { siteId: site.id, siteWide, userId: session!.userId }, folderId, authorized);
    if (loaded.response) return loaded.response;
    const { space, folder } = loaded;

    const branch = await listMediaFolderDescendantIds(site.id, space.id, folderId);
    if (!await canChangeMediaFolders({ siteId: site.id, siteWide, actorId: session!.userId, space, folderIds: branch })) {
      return nextMediaSpaceError("space_forbidden");
    }

    // Deleting a Folder deletes its branch, and takes it out of its parent.
    if (
      await hasLockedMediaFolderInBranch(site.id, space.id, folderId) ||
      await hasLockedMediaFolder(site.id, space.id, [folder.parentId])
    ) {
      return NextResponse.json(
        { error: "media_folder_locked", message: "The Media Folder is locked." },
        { status: 409 },
      );
    }

    const moduleReferences = await collectInstalledModuleMediaFolderReferences(site.id, space.id, folderId);
    if (moduleReferences.length > 0) {
      return NextResponse.json({
        error: "media_folder_in_use",
        message: `Media Folder branch is still referenced by installed Module packages: ${moduleReferences.map((entry) => `${entry.packageName} (key=${entry.key}, folder=${entry.folderId})`).join("; ")}. Rebind these names or remove the packages before deleting.`,
      }, { status: 409 });
    }

    const deleted = await deleteMediaFolderBySite(site.id, space.id, folderId);
    if (deleted) {
      clearSiteConfigCache(site.id);
    }

    return NextResponse.json({
      ok: deleted,
    });
  } catch (error) {
    return nextMediaRouteFailure(request, error, {
      siteKey,
      event: "media.folder.delete_failed",
      code: "media_folder_delete_failed",
      message: "Media Folder delete failed.",
    });
  }
}
