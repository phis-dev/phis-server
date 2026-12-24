import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { getMediaAssetBySiteAndId } from "@/db/media";
import { ensureImageAssetVariant } from "@/lib/image-variants";
import { canDeliverMediaAsset, mediaDeliveryCacheControl, mediaDeliveryNotModified, mediaDeliverySafetyHeaders } from "@/lib/media-delivery";
import { PhisMediaStorageRefusedError } from "@/lib/media-storage-route";
import { guardPhiTransportRequest } from "@/lib/api-v1-guard";
import { resolveSiteFromHeaders } from "@/lib/site-context";
import { normalizeNonNegativeInteger, parseStrictPositiveInt } from "@/lib/helpers/request";

async function deliver(
  request: NextRequest,
  rawId: string,
  rawVariantKey: string,
) {
  // Delivery asks no key of its own; over the transport host it takes the Site's like everything else.
  const unkeyed = await guardPhiTransportRequest(request);
  if (unkeyed) return unkeyed;
  const site = await resolveSiteFromHeaders(request.headers);
  const id = parseStrictPositiveInt(rawId) ?? 0;
  const variantKey = normalizeNonNegativeInteger(rawVariantKey);
  if (!site || id <= 0 || variantKey === null) {
    return new NextResponse(null, { status: 404 });
  }
  const asset = await getMediaAssetBySiteAndId(site.id, id);
  if (!asset || !await canDeliverMediaAsset(request, asset)) {
    return new NextResponse(null, { status: 404 });
  }
  // The variant as ensured: its head and its storage come with it, so nothing here reads them again.
  let variant;
  try {
    variant = await ensureImageAssetVariant(asset, variantKey, site.key);
  } catch (error) {
    if (error instanceof PhisMediaStorageRefusedError) return error.refusal;
    throw error;
  }
  if (!variant) return new NextResponse(null, { status: 404 });
  const { head, storage } = variant;
  const contentType = head.contentType || variant.contentType;
  const headers = new Headers({
    "content-type": contentType,
    "content-length": String(head.byteSize),
    etag: `"${head.etag}"`,
    "cache-control": mediaDeliveryCacheControl(request, asset),
    "last-modified": new Date(head.lastModifiedAt).toUTCString(),
    ...mediaDeliverySafetyHeaders(contentType, asset.originalName),
  });
  const notModified = mediaDeliveryNotModified(request, headers);
  if (notModified) return notModified;
  if (request.method === "HEAD") return new NextResponse(null, { status: 200, headers });
  const body = await storage.getObjectStream(variant.storageKey);
  return body
    ? new NextResponse(body, { status: 200, headers })
    : new NextResponse(null, { status: 404 });
}

type Context = { params: Promise<{ id: string; variantKey: string }> };

export async function GET(request: NextRequest, context: Context) {
  const params = await context.params;
  return deliver(request, params.id, params.variantKey);
}

export async function HEAD(request: NextRequest, context: Context) {
  const params = await context.params;
  return deliver(request, params.id, params.variantKey);
}
