import { NextRequest, NextResponse } from "next/server";

import {
  abortMediaUploadSessionByToken,
  claimMediaUploadSessionForFinalize,
  createMediaAssetFromUploadSession,
  getMediaAssetBySiteAndChecksum,
  getMediaUploadSessionByToken,
  releaseMediaUploadSessionFinalizeClaim,
} from "@/db/media";
import {
  ensureSiteMediaConfig,
  getMediaSpaceById,
  getMediaStorageProfile,
  PhiMediaLifecycleStatus,
} from "@/db/media-spaces";
import { clearSiteConfigCache } from "@/db/site-config";
import {
  PHI_IMAGE_DECODE_LIMIT_BYTES,
  PHI_IMAGE_MAX_EDGE_PX,
  PHI_SVG_SCAN_LIMIT_BYTES,
  isPhiImageTooLarge,
  isSvgContentType,
  judgePhiMediaContent,
  readImageMetadata,
  validateSvgUpload,
} from "@/lib/media-content-check";
import { PHI_MEDIA_SNIFF_HEAD_BYTES } from "@/lib/media-content-sniffer";
import { PhiMediaKind, resolvePhiMediaKindFromContentType } from "@/lib/constants/media";
import { readPhiFontMetrics } from "@/lib/font-metrics";
import { openPhisMediaStorageForRoute } from "@/lib/media-storage-route";
import { logRuntimeEvent, normalizeLogThrowable } from "@/lib/log";
import {
  isPhiMediaUploadBodyProxied,
  PhiMediaUploadSessionStatus,
} from "@/lib/media-upload-sessions";
import { serializeMediaAssetForDetail } from "@/lib/media-response";
import { requireMediaSpaceWriteContext } from "@/lib/guards/site-media-api";
import { nextMediaError } from "../../_helpers";
import { readPhisMediaRequestArea } from "@/lib/media-request-area";

export const dynamic = "force-dynamic";

/*
 * How much of an object `finalize` is willing to hold at once is stated beside the checks themselves, in
 * `media-content-check.ts`: the SVG scan limit (a refusal) and the image decode limit (a skip). It used to
 * hold all of it, three times over; the settle is a copy now.
 */
/*
 * A whole font in hand, which is what reading its tables needs -- a woff2 keeps them behind one Brotli
 * stream, so there is no prefix that answers. Generous for a format where a full family is well under a
 * megabyte, and a ceiling all the same.
 */
const PHI_FONT_READ_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * The completion report the plan's issuer asked the Client to bring back.
 *
 * Read as one opaque value and handed to the Provider unchanged: Core validating another Provider's
 * report would be Core knowing that Provider. An absent body is the ordinary case -- a plan that
 * delivered its body in one request has nothing to report.
 */
function readUploadCompletion(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  return (body as { completion?: unknown }).completion;
}

type FinalizeParams = { params: Promise<{ token: string }> | { token: string } };
/** The claim one request holds, and the status the session had before it. */
type FinalizeClaim = { token: string; status: number };

export async function POST(request: NextRequest, context: FinalizeParams) {
  const held: { claim?: FinalizeClaim } = {};
  try {
    return await finalizeUpload(request, context, held);
  } catch (error) {
    // Everything that tears the session down has its own handling; anything else leaves it retryable.
    if (held.claim) {
      await releaseMediaUploadSessionFinalizeClaim(held.claim.token, held.claim.status).catch(() => {});
    }
    throw error;
  }
}

async function finalizeUpload(
  request: NextRequest,
  { params }: FinalizeParams,
  held: { claim?: FinalizeClaim },
) {
  const resolvedParams = await Promise.resolve(params);
  const token = resolvedParams.token?.trim() || "";
  if (!token) {
    return nextMediaError("missing_upload_token", "Missing upload token.", 400);
  }

  let uploadSession: Awaited<ReturnType<typeof getMediaUploadSessionByToken>> | undefined;
  const { site, session: authSession, error } = await requireMediaSpaceWriteContext(request, async () => {
    // The staged session is the destination. Reading it here rather than trusting a query parameter
    // means the authority is decided by where the bytes will actually land.
    uploadSession = await getMediaUploadSessionByToken(token);
    return uploadSession?.spaceId ?? null;
  });
  if (error) {
    return error;
  }

  const body = await request.json().catch(() => null);

  // Read once: by the guard's resolver where it ran, here where Media authority made it unnecessary.
  const session = uploadSession === undefined ? await getMediaUploadSessionByToken(token) : uploadSession;
  if (!session || session.siteId !== site.id) {
    return nextMediaError("upload_session_not_found", "Upload session not found.", 404);
  }

  if (!authSession) {
    return nextMediaError("authentication_required", "Authentication required.", 401);
  }
  if (session.actorUserId !== authSession.userId) {
    return nextMediaError("upload_session_not_found", "Upload session not found.", 404);
  }

  // Another finalize holds it; nothing here may touch the staged object or the reservation.
  if (session.status === PhiMediaUploadSessionStatus.Finalizing) {
    return nextMediaError("upload_session_finalizing", "Upload session is already being finalized.", 409);
  }

  if (new Date(session.expiresAt).getTime() <= Date.now()) {
    await abortMediaUploadSessionByToken(token);
    return nextMediaError("upload_session_expired", "Upload session expired.", 410);
  }

  // Only the plan that streams through Core lets Core record that the body arrived. On any other plan
  // the stored object is the sole evidence, which `completeUpload` below is what asks for.
  if (
    isPhiMediaUploadBodyProxied(session.uploadPlanKind) &&
    session.status !== PhiMediaUploadSessionStatus.Uploaded
  ) {
    return nextMediaError("upload_body_missing", "Upload body missing.", 409);
  }

  const profile = await getMediaStorageProfile(site.id, session.storageProfileId);
  if (!profile) return nextMediaError("storage_profile_unavailable", "Storage Profile is unavailable.", 503);
  const openedStorage = await openPhisMediaStorageForRoute(profile, site.key);
  if (openedStorage.refusal) return openedStorage.refusal;
  const storageService = openedStorage.storage;

  // From here on a failure deletes the objects, so only one request per session may get here. A second
  // finalize for the same token is told so and touches nothing -- its cleanup is what used to delete the
  // bytes the first one's Asset points at.
  const claimed = await claimMediaUploadSessionForFinalize(
    token,
    isPhiMediaUploadBodyProxied(session.uploadPlanKind) ? PhiMediaUploadSessionStatus.Uploaded : null,
  );
  if (!claimed) {
    return nextMediaError(
      "upload_session_finalizing",
      "Upload session is already being finalized.",
      409,
    );
  }
  held.claim = { token, status: session.status };

  // Settle the staged object first: a Provider that had the Client deliver its body in pieces assembles
  // it here, and one that took it whole simply looks. What the Client brought back travels through
  // unread -- Core has no business interpreting another Provider's completion report.
  const staged = await storageService.completeUpload({
    storageKey: session.stagingStorageKey,
    completion: readUploadCompletion(body),
  }).catch(() => null);
  if (!staged) {
    await abortMediaUploadSessionByToken(token, { claimed: true });
    return nextMediaError("temporary_upload_not_found", "Temporary upload not found.", 404);
  }
  if (staged.byteSize !== session.sizeBytes) {
    await storageService.deleteObject(session.stagingStorageKey).catch(() => {});
    await abortMediaUploadSessionByToken(token, { claimed: true });
    return nextMediaError("upload_size_mismatch", "Upload size mismatch.", 400);
  }

  /*
   * What the object turned out to be, which is the first point in the whole flow where anyone knows.
   *
   * `uploads/init` could only weigh the declared type, and the declaration is written by the one party
   * a content rule exists for. Here the bytes answer instead -- the first few kilobytes of them, so
   * identifying a four gigabyte video costs the same as identifying a thumbnail, and a Provider that
   * stores remotely reads a range rather than the body.
   *
   * A mismatch is not itself a refusal. Browsers label inconsistently and honest files arrive
   * mislabelled all the time, so the stored type simply becomes the true one. What is refused is the
   * Space rule applied again to what actually arrived: not "you said something else" but "this does
   * not belong here", which is the only part a person can act on.
   */
  const head = await storageService.readObjectHead(session.stagingStorageKey, PHI_MEDIA_SNIFF_HEAD_BYTES);
  const targetSpace = await getMediaSpaceById(site.id, session.spaceId);
  const mediaConfig = await ensureSiteMediaConfig(site.id);
  const judged = judgePhiMediaContent(
    head ?? Buffer.alloc(0),
    session.contentType,
    targetSpace,
    mediaConfig,
  );
  const { contentType, sniffed } = judged;
  if (!judged.allowed) {
    await storageService.deleteObject(session.stagingStorageKey).catch(() => {});
    await abortMediaUploadSessionByToken(token, { claimed: true });
    logRuntimeEvent("warn", "media.upload.content_refused", {
      area: readPhisMediaRequestArea(request),
      userId: authSession.userId,
      message: "Upload refused: the object is not what this Media Space accepts.",
      siteKey: site.key,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: {
        originalName: session.filename,
        declaredContentType: session.contentType,
        contentType,
        evidence: sniffed.evidence,
        sizeBytes: session.sizeBytes,
      },
    });
    return nextMediaError(
      "content_type_not_allowed",
      "That kind of file does not belong in this Media Space.",
      415,
    );
  }

  /*
   * What the object is decides whether it is a duplicate, so every plan is judged here rather than at
   * the transport that happened to carry it.
   *
   * The session's own digest comes first: on a proxied body Core hashed it in flight, and on a
   * presigned one the endpoint refused anything that did not match what the client stated. Failing
   * both, whatever the Provider can attest about the stored object -- and where it can attest nothing,
   * nothing is recorded. `getMediaAssetBySiteAndChecksum` then decides whether the digest is one that
   * can answer "is this the same file" at all; a CRC or an MD5 is kept as evidence of an intact
   * transfer without being compared.
   */
  const stagedChecksum = session.checksumAlgorithm && session.checksumValue
    ? { algorithm: session.checksumAlgorithm, value: session.checksumValue }
    : staged.checksum ?? null;

  /*
   * Where both sides have an opinion, they have to agree.
   *
   * The session's digest was signed into the upload and the Provider's was read off the stored object, so
   * two different answers mean one of them is not about these bytes -- a Provider that ignored the digest
   * it was handed, an object written by something else at the same key, or an assembly divided differently
   * than Core believes. Recording either would put a wrong figure in the column duplicate detection
   * compares, and a wrong figure there refuses somebody else's upload later.
   */
  if (
    session.checksumAlgorithm && session.checksumValue && staged.checksum &&
    (staged.checksum.algorithm !== session.checksumAlgorithm || staged.checksum.value !== session.checksumValue)
  ) {
    await abortMediaUploadSessionByToken(token, { claimed: true });
    logRuntimeEvent("error", "media.upload.checksum_mismatch", {
      area: readPhisMediaRequestArea(request),
      userId: authSession.userId,
      message: "The stored object's digest is not the one the upload was signed for.",
      siteKey: site.key,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: {
        signed: `${session.checksumAlgorithm}:${session.checksumValue}`,
        stored: `${staged.checksum.algorithm}:${staged.checksum.value}`,
        sizeBytes: session.sizeBytes,
      },
    });
    return nextMediaError(
      "checksum_mismatch",
      "The stored object does not carry the checksum this upload was signed for.",
      409,
    );
  }

  if (stagedChecksum) {
    const existingAsset = await getMediaAssetBySiteAndChecksum(site.id, session.spaceId, stagedChecksum);
    if (existingAsset) {
      await storageService.deleteObject(session.stagingStorageKey).catch(() => {});
      await abortMediaUploadSessionByToken(token, { claimed: true });
      logRuntimeEvent("warn", "media.upload.duplicate", {
        area: readPhisMediaRequestArea(request),
        userId: authSession.userId,
        message: "Duplicate media asset upload rejected.",
        siteKey: site.key,
        method: request.method,
        path: request.nextUrl.pathname,
        meta: {
          originalName: session.filename,
          contentType: session.contentType,
          sizeBytes: session.sizeBytes,
          checksum: `${stagedChecksum.algorithm}:${stagedChecksum.value}`,
        },
      });
      return NextResponse.json(
        {
          error: "media_asset_exists",
          message: "This asset already exists.",
          asset: serializeMediaAssetForDetail(existingAsset),
        },
        { status: 409 },
      );
    }
  }

  /*
   * The one read that still needs more than a prefix, and only for the kind that cannot be checked
   * without it. Everything else below works from the head or from the Provider's own metadata.
   */
  let scannedBody: Buffer | null = null;
  if (isSvgContentType(contentType)) {
    if (staged.byteSize > PHI_SVG_SCAN_LIMIT_BYTES) {
      await storageService.deleteObject(session.stagingStorageKey).catch(() => {});
      await abortMediaUploadSessionByToken(token, { claimed: true });
      return nextMediaError(
        "unsafe_svg_upload",
        `An SVG larger than ${PHI_SVG_SCAN_LIMIT_BYTES} bytes cannot be checked and is not accepted.`,
        413,
      );
    }
    scannedBody = await storageService.readObjectHead(session.stagingStorageKey, staged.byteSize);
  }
  if (isSvgContentType(contentType) && !scannedBody) {
    await abortMediaUploadSessionByToken(token, { claimed: true });
    return nextMediaError("temporary_upload_not_found", "Temporary upload not found.", 404);
  }

  const svgValidationError = scannedBody ? validateSvgUpload(scannedBody, contentType) : null;
  if (svgValidationError) {
    await storageService.deleteObject(session.stagingStorageKey).catch(() => {});
    await abortMediaUploadSessionByToken(token, { claimed: true });
    logRuntimeEvent("warn", "media.upload.svg_rejected", {
      area: readPhisMediaRequestArea(request),
      userId: authSession.userId,
      message: svgValidationError,
      siteKey: site.key,
      method: request.method,
      path: request.nextUrl.pathname,
      meta: {
        originalName: session.filename,
        contentType: session.contentType,
        sizeBytes: session.sizeBytes,
      },
    });
    return nextMediaError("unsafe_svg_upload", svgValidationError, 400);
  }

  /*
   * A decode, and therefore the only place a whole object is still held -- bounded, and only for the
   * kind that has anything to decode. An SVG is already in hand from the scan above.
   */
  const shouldDecode = contentType.trim().toLowerCase().startsWith("image/")
    && staged.byteSize <= PHI_IMAGE_DECODE_LIMIT_BYTES;
  const decodableBody = scannedBody ?? (shouldDecode ? await storageService.getObject(session.stagingStorageKey) : null);
  const imageMeta = decodableBody
    ? await readImageMetadata(decodableBody, contentType)
    : { width: null, height: null, blurDataUrl: null };
  /*
   * The Asset stores its edges as SMALLINT, which is more than any image a Site serves needs. One past
   * it is refused here, with a reason, instead of failing the insert below -- that failure was a 500,
   * and its cleanup deleted the upload the person had just sent.
   */
  if (isPhiImageTooLarge(imageMeta)) {
    await storageService.deleteObject(session.stagingStorageKey).catch(() => {});
    await abortMediaUploadSessionByToken(token, { claimed: true });
    return nextMediaError(
      "image_too_large",
      `An image may be at most ${PHI_IMAGE_MAX_EDGE_PX} pixels on either edge.`,
      422,
    );
  }

  /*
   * A typeface states its own proportions, and this is the only moment anyone will read them.
   *
   * A font delivered from the Media library has no fallback face, so the browser sets the page in a
   * substitute and reflows when the real file lands. The `size-adjust` and `*-override` descriptors
   * that prevent it are arithmetic on numbers inside the file, and a render must not be opening font
   * files to find them. So they are read here, once, and travel with the Asset.
   *
   * A font that cannot be read is still stored. It simply arrives without metrics, and a Theme that
   * uses it falls back to an unadjusted face -- which is exactly where everything stood before.
   */
  const fontBody = resolvePhiMediaKindFromContentType(contentType) === PhiMediaKind.Font
    && staged.byteSize <= PHI_FONT_READ_LIMIT_BYTES
    ? await storageService.getObject(session.stagingStorageKey)
    : null;
  const fontMetrics = fontBody ? readPhiFontMetrics(fontBody) : null;
  const assetMeta = fontMetrics ? { ...(session.meta ?? {}), font: fontMetrics } : session.meta ?? null;

  try {
    const targetStorageKey = session.finalStorageKey ?? session.stagingStorageKey;
    const finalObject = await storageService.copyObject({
      sourceKey: session.stagingStorageKey,
      targetKey: targetStorageKey,
      // The measured type, not the claimed one: what a Provider stores is what delivery hands back.
      contentType,
      metadata: {
        token: session.token,
        siteKey: site.key,
        filename: session.filename,
      },
    });
    if (!finalObject) {
      throw new Error("Failed to settle the staged object onto its final key.");
    }

    // The settle may have copied the object onto its final key, so the Provider is asked again rather
    // than assumed to answer the same -- but what the staged object established outranks it, because
    // that is the digest something actually verified.
    const checksum = stagedChecksum ?? finalObject.checksum ?? null;

    // The Space decides what the Asset is visible to until a Module widens it for a purpose. The row
    // and the committed reservation land in one transaction: exactly what was reserved moves to used
    // and the session closes with it. The PUT step already enforces that the stored object matches the
    // declared size, so declared and actual are equal today.
    const asset = await createMediaAssetFromUploadSession(token, {
      siteId: site.id,
      spaceId: session.spaceId,
      spaceKind: targetSpace?.kind ?? null,
      folderId: session.folderId,
      createdByUserId: session.actorUserId,
      updatedByUserId: session.actorUserId,
      storageProfileId: session.storageProfileId,
      storageKey: finalObject.storageKey,
      originalName: session.filename,
      contentType,
      bytes: finalObject.byteSize,
      checksumAlgorithm: checksum?.algorithm ?? null,
      checksumValue: checksum?.value ?? null,
      width: imageMeta.width,
      height: imageMeta.height,
      blurDataUrl: imageMeta.blurDataUrl,
      meta: assetMeta,
      title: null,
      altText: null,
      lifecycleStatus: PhiMediaLifecycleStatus.Ready,
      // No explicit policy: the Space decides, and only a Module widens it for a purpose.
      presentationFlags: session.presentationFlags,
    });
    // Only when it is a different object: a plan that staged straight onto its final key has nothing
    // left over, and deleting the staging key there would delete the Asset.
    if (targetStorageKey !== session.stagingStorageKey) {
      await storageService.deleteObject(session.stagingStorageKey).catch(() => {});
    }
    clearSiteConfigCache(site.id);

    return NextResponse.json({
      asset: serializeMediaAssetForDetail(asset),
    });
  } catch (finalizeError) {
    logRuntimeEvent("error", "media.upload.finalize_failed", {
      area: readPhisMediaRequestArea(request),
      userId: authSession.userId,
      message: finalizeError instanceof Error ? finalizeError.message : "Finalize failed.",
      siteKey: site.key,
      method: request.method,
      path: request.nextUrl.pathname,
      error: normalizeLogThrowable(finalizeError),
      meta: {
        originalName: session.filename,
        contentType: session.contentType,
        sizeBytes: session.sizeBytes,
        storageKey: session.finalStorageKey ?? session.stagingStorageKey,
      },
    });

    await storageService.deleteObject(session.stagingStorageKey).catch(() => {});
    if (session.finalStorageKey) {
      await storageService.deleteObject(session.finalStorageKey).catch(() => {});
    }
    await abortMediaUploadSessionByToken(token, { claimed: true });
    return NextResponse.json(
      {
        error: "finalize_failed",
        message: finalizeError instanceof Error ? finalizeError.message : "Finalize failed.",
      },
      { status: 500 },
    );
  }
}
