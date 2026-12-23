import "server-only";

import { createHash } from "node:crypto";

import { NextResponse } from "next/server";
import sharp, { type Sharp } from "sharp";

import { getImageAssetVariantByAssetIdAndKey, upsertImageAssetVariant, type MediaAssetRecord } from "@/db/media";
import {
  PhiImageAssetVariantSpecFlags,
  PhiMediaKind,
  resolvePhiImageAssetVariantKeyName,
  resolvePhiImageAssetVariantSpec,
  resolvePhiMediaKindFromContentType,
  type PhiImageAssetVariantSpec,
} from "@/lib/constants/media";
import { normalizeMediaFocalRect } from "@/db/media";
import type { PhisMediaObjectHead } from "@phis/contracts/addon";
import type { PhisMediaStorageService } from "@/lib/media-storage";
import { PhisMediaStorageRefusedError, requirePhisMediaStorage } from "@/lib/media-storage-route";
import { getMediaStorageProfile } from "@/db/media-spaces";

export type EnsureImageAssetVariantResult = {
  storageKey: string;
  byteSize: number;
  contentType: string;
  etag: string;
  width: number;
  height: number;
  variantKey: number;
  variantName: string | null;
  /**
   * The object as its storage answers for it, and that storage. The delivery route streams from here;
   * reading the variant row, the Profile and the head again after this cost it twice the work.
   */
  head: PhisMediaObjectHead;
  storage: PhisMediaStorageService;
};

/**
 * The object key of one rendition, ending in its format's extension. A crop around a focal rectangle names
 * the rectangle: a render still running for the previous one writes elsewhere, and its row no longer
 * matches. Not `variantVersion`, which starts over once the rectangle was cleared.
 */
function buildVariantStorageKey(
  assetStorageKey: string,
  variantKey: number,
  format: PhiImageAssetVariantSpec["format"],
  focalRect: ReturnType<typeof normalizeMediaFocalRect>,
) {
  const normalizedAssetKey = assetStorageKey.trim().replace(/\/+$/g, "");
  const crop = focalRect
    ? `.${createHash("sha256").update([focalRect.x, focalRect.y, focalRect.width, focalRect.height].join(",")).digest("hex").slice(0, 12)}`
    : "";
  return `${normalizedAssetKey}.__variants/${variantKey}${crop}.${format === "jpeg" ? "jpg" : "webp"}`;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function resolveCoverCropBox(
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
  focalRect: ReturnType<typeof normalizeMediaFocalRect>,
) {
  const targetRatio = targetWidth / targetHeight;
  let cropWidth = sourceWidth;
  let cropHeight = Math.round(cropWidth / targetRatio);

  if (cropHeight > sourceHeight) {
    cropHeight = sourceHeight;
    cropWidth = Math.round(cropHeight * targetRatio);
  }

  cropWidth = Math.max(1, Math.min(sourceWidth, cropWidth));
  cropHeight = Math.max(1, Math.min(sourceHeight, cropHeight));

  let left = Math.round((sourceWidth - cropWidth) / 2);
  let top = Math.round((sourceHeight - cropHeight) / 2);

  if (focalRect) {
    const focalLeft = focalRect.x * sourceWidth;
    const focalTop = focalRect.y * sourceHeight;
    const focalRight = (focalRect.x + focalRect.width) * sourceWidth;
    const focalBottom = (focalRect.y + focalRect.height) * sourceHeight;
    const focalCenterX = (focalLeft + focalRight) / 2;
    const focalCenterY = (focalTop + focalBottom) / 2;

    left = Math.round(focalCenterX - cropWidth / 2);
    top = Math.round(focalCenterY - cropHeight / 2);

    if (cropWidth >= (focalRight - focalLeft)) {
      left = clamp(left, Math.ceil(focalRight - cropWidth), Math.floor(focalLeft));
    }
    if (cropHeight >= (focalBottom - focalTop)) {
      top = clamp(top, Math.ceil(focalBottom - cropHeight), Math.floor(focalTop));
    }
  }

  left = clamp(left, 0, Math.max(0, sourceWidth - cropWidth));
  top = clamp(top, 0, Math.max(0, sourceHeight - cropHeight));

  return {
    left,
    top,
    width: cropWidth,
    height: cropHeight,
  };
}

function sanitizeExtractArea(
  cropBox: ReturnType<typeof resolveCoverCropBox>,
  sourceWidth: number,
  sourceHeight: number,
) {
  const width = clamp(Math.trunc(cropBox.width), 1, sourceWidth);
  const height = clamp(Math.trunc(cropBox.height), 1, sourceHeight);
  const left = clamp(Math.trunc(cropBox.left), 0, Math.max(0, sourceWidth - width));
  const top = clamp(Math.trunc(cropBox.top), 0, Math.max(0, sourceHeight - height));

  return { left, top, width, height };
}

function resolveVariantContentType(format: PhiImageAssetVariantSpec["format"]) {
  return format === "jpeg" ? "image/jpeg" : "image/webp";
}

/**
 * The encoder of a format. A JPEG has no transparency, so a transparent original is laid on white first:
 * left to the encoder it would come out on black, which is no preview anybody chose.
 */
function encodeVariant(pipeline: Sharp, spec: PhiImageAssetVariantSpec) {
  return spec.format === "jpeg"
    ? pipeline.flatten({ background: "#ffffff" }).jpeg({ quality: spec.quality, mozjpeg: true })
    : pipeline.webp({ quality: spec.quality });
}

function isImageAsset(asset: MediaAssetRecord) {
  return resolvePhiMediaKindFromContentType(asset.contentType) === PhiMediaKind.Image;
}

/**
 * How long one render is shared. A storage call has no time limit of its own (the S3 client sets none), so
 * past this a later request renders for itself instead of joining one that may never settle.
 */
export const PHI_SHARED_VARIANT_RENDER_LIMIT_MS = 60_000;

/**
 * The renditions this process is making right now, so that requests arriving together for a missing one
 * decode and encode it once. An entry lives only while its render runs, and at most the limit above.
 */
const pendingImageAssetVariants = new Map<string, Promise<EnsureImageAssetVariantResult | null>>();

export async function ensureImageAssetVariant(
  asset: MediaAssetRecord,
  variantKey: number,
  siteKey?: string | null,
): Promise<EnsureImageAssetVariantResult | null> {
  if (!isImageAsset(asset)) {
    return null;
  }

  const spec = resolvePhiImageAssetVariantSpec(variantKey);
  if (!spec) {
    return null;
  }

  // Only a cover crop depends on the focal rectangle.
  const focalRect = spec.fit === "cover"
    ? normalizeMediaFocalRect(asset.meta && typeof asset.meta === "object" ? asset.meta.focalRect : null)
    : null;
  const variantStorageKey = buildVariantStorageKey(asset.storageKey, variantKey, spec.format, focalRect);

  // Everything that decides which object is made and where. Nothing awaits between lookup and entry.
  const renderKey = JSON.stringify([asset.siteId, asset.id, asset.storageProfileId, asset.variantVersion, variantStorageKey]);
  let pending = pendingImageAssetVariants.get(renderKey);
  if (!pending) {
    const render = loadOrRenderImageAssetVariant(asset, variantKey, spec, focalRect, variantStorageKey, siteKey);
    // Only its own entry: after the limit the key may hold a later render.
    const release = () => {
      clearTimeout(timer);
      if (pendingImageAssetVariants.get(renderKey) === shared) pendingImageAssetVariants.delete(renderKey);
    };
    const shared = render.finally(release);
    const timer = setTimeout(release, PHI_SHARED_VARIANT_RENDER_LIMIT_MS);
    pendingImageAssetVariants.set(renderKey, shared);
    pending = shared;
  }

  try {
    return await pending;
  } catch (error) {
    if (!(error instanceof PhisMediaStorageRefusedError)) throw error;
    // The refusal is a response and its body is read once: every waiting request answers with its own copy.
    const copy = error.refusal.clone();
    throw new PhisMediaStorageRefusedError(new NextResponse(copy.body, copy));
  }
}

async function loadOrRenderImageAssetVariant(
  asset: MediaAssetRecord,
  variantKey: number,
  spec: PhiImageAssetVariantSpec,
  focalRect: ReturnType<typeof normalizeMediaFocalRect>,
  variantStorageKey: string,
  siteKey?: string | null,
): Promise<EnsureImageAssetVariantResult | null> {
  const existing = await getImageAssetVariantByAssetIdAndKey(asset.id, variantKey);

  const createStorageService = async (storageProfileId: number) => {
    const profile = await getMediaStorageProfile(asset.siteId, storageProfileId);
    if (!profile) {
      throw new Error(`Media Storage Profile ${storageProfileId} is unavailable.`);
    }
    return await requirePhisMediaStorage(profile, siteKey);
  };

  if (existing && existing.storageKey === variantStorageKey) {
    const existingStorageService = await createStorageService(existing.storageProfileId);
    const existingHead = await existingStorageService.headObject(existing.storageKey);
    if (existingHead) {
      return {
        storageKey: existing.storageKey,
        byteSize: existingHead.byteSize,
        contentType: existingHead.contentType,
        etag: existingHead.etag,
        width: existing.width,
        height: existing.height,
        variantKey: existing.variantKey,
        variantName: resolvePhiImageAssetVariantKeyName(existing.variantKey),
        head: existingHead,
        storage: existingStorageService,
      };
    }
  }

  const storageService = await createStorageService(asset.storageProfileId);
  const sourceBody = await storageService.getObject(asset.storageKey);
  if (!sourceBody) {
    return null;
  }

  const normalizedVariantKey = variantKey;
  /*
   * A variant is never larger than its original, unless it promises its exact box: a link preview's
   * picture is stated in the head as 1200 x 630 before anybody fetches it, so a smaller original is
   * enlarged to that rather than delivered at its own size.
   */
  const withoutEnlargement = (spec.flags & PhiImageAssetVariantSpecFlags.ExactSize) === 0;
  // One decode: the orientation is applied in the pipeline that resizes, never to an encoded copy first.
  const oriented = () => sharp(sourceBody, { failOn: "none" }).autoOrient();
  const sourceMetadata = await sharp(sourceBody, { failOn: "none" }).metadata();
  // The crop box is measured on the picture as it is shown, not as it is stored.
  const { width: sourceWidth, height: sourceHeight } = sourceMetadata.autoOrient ?? sourceMetadata;

  let pipeline = oriented();
  let fallbackPipeline: Sharp | null = null;
  if (focalRect && sourceWidth && sourceHeight) {
    const cropBox = resolveCoverCropBox(sourceWidth, sourceHeight, spec.width, spec.height, focalRect);
    const extractArea = sanitizeExtractArea(cropBox, sourceWidth, sourceHeight);
    fallbackPipeline = oriented().resize(spec.width, spec.height, {
      fit: spec.fit,
      withoutEnlargement,
    });
    pipeline = pipeline.extract(extractArea).resize(spec.width, spec.height, {
      fit: "fill",
      withoutEnlargement,
    });
  } else {
    pipeline = pipeline.resize(spec.width, spec.height, {
      fit: spec.fit,
      withoutEnlargement,
      background: spec.fit === "contain" ? { r: 0, g: 0, b: 0, alpha: 0 } : undefined,
    });
  }

  pipeline = encodeVariant(pipeline, spec);
  fallbackPipeline = fallbackPipeline ? encodeVariant(fallbackPipeline, spec) : null;

  let rendered: Awaited<ReturnType<typeof pipeline.toBuffer>>;
  try {
    rendered = await pipeline.toBuffer({ resolveWithObject: true });
  } catch (error) {
    if (!fallbackPipeline) {
      throw error;
    }
    rendered = await fallbackPipeline.toBuffer({ resolveWithObject: true });
  }
  const storedObject = await storageService.putObject({
    storageKey: variantStorageKey,
    body: rendered.data,
    contentType: resolveVariantContentType(spec.format),
    metadata: {
      assetId: String(asset.id),
      siteId: String(asset.siteId),
      sourceStorageKey: asset.storageKey,
      variantKey: String(normalizedVariantKey),
      variantName: resolvePhiImageAssetVariantKeyName(normalizedVariantKey) ?? "",
    },
  });

  await upsertImageAssetVariant({
    assetId: asset.id,
    variantKey: normalizedVariantKey,
    storageProfileId: asset.storageProfileId,
    storageKey: storedObject.storageKey,
    contentType: storedObject.contentType,
    bytes: storedObject.byteSize,
    // What the Provider can attest, not what its ETag happens to hold.
    checksumAlgorithm: storedObject.checksum?.algorithm ?? null,
    checksumValue: storedObject.checksum?.value ?? null,
    width: rendered.info.width ?? spec.width,
    height: rendered.info.height ?? spec.height,
    blurDataUrl: null,
  });

  // The row no longer names the rendition it held: its object goes, or nothing would ever name it again.
  if (existing && existing.storageKey !== storedObject.storageKey) {
    await (await createStorageService(existing.storageProfileId)).deleteObject(existing.storageKey).catch(() => false);
  }

  return {
    storageKey: storedObject.storageKey,
    byteSize: storedObject.byteSize,
    contentType: storedObject.contentType,
    etag: storedObject.etag,
    width: rendered.info.width ?? spec.width,
    height: rendered.info.height ?? spec.height,
    variantKey: normalizedVariantKey,
    variantName: resolvePhiImageAssetVariantKeyName(normalizedVariantKey),
    head: storedObject,
    storage: storageService,
  };
}
