import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { getMediaAssetBySiteAndId } from "@/db/media";
import { ensureFontAssetSubset } from "@/lib/font-subsets";
import { canDeliverMediaAsset, mediaDeliveryCacheControl, mediaDeliveryNotModified, mediaDeliverySafetyHeaders } from "@/lib/media-delivery";
import { PhisMediaStorageRefusedError } from "@/lib/media-storage-route";
import { guardPhiTransportRequest } from "@/lib/api-v1-guard";
import { resolveSiteFromHeaders } from "@/lib/site-context";
import { normalizeNonNegativeInteger, parseStrictPositiveInt } from "@/lib/helpers/request";

/**
 * One unicode cut of a font Asset, made on the first request for it.
 *
 * A route beside `/variants` rather than a kind of variant: that route answers a non-image with a fixed
 * icon by contract, and a cut is not a rendition of a picture. Delivery is the original's -- the same
 * policy check before any lookup, the same revision-keyed caching -- because a cut is the same file,
 * only shorter.
 */
async function deliver(request: NextRequest, rawId: string, rawSubsetKey: string) {
  // Delivery asks no key of its own; over the transport host it takes the Site's like everything else.
  const unkeyed = await guardPhiTransportRequest(request);
  if (unkeyed) return unkeyed;
  const site = await resolveSiteFromHeaders(request.headers);
  const id = parseStrictPositiveInt(rawId) ?? 0;
  const subsetKey = normalizeNonNegativeInteger(rawSubsetKey);
  if (!site || id <= 0 || subsetKey === null) {
    return new NextResponse(null, { status: 404 });
  }
  const asset = await getMediaAssetBySiteAndId(site.id, id);
  if (!asset || !await canDeliverMediaAsset(request, asset)) {
    return new NextResponse(null, { status: 404 });
  }
  let subset;
  try {
    subset = await ensureFontAssetSubset(asset, subsetKey, site.key);
  } catch (error) {
    if (error instanceof PhisMediaStorageRefusedError) return error.refusal;
    throw error;
  }
  if (!subset) return new NextResponse(null, { status: 404 });
  const { head, storage } = subset;
  const contentType = "font/woff2";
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
  const body = await storage.getObjectStream(subset.storageKey);
  return body
    ? new NextResponse(body, { status: 200, headers })
    : new NextResponse(null, { status: 404 });
}

type Context = { params: Promise<{ id: string; subsetKey: string }> };

export async function GET(request: NextRequest, context: Context) {
  const params = await context.params;
  return deliver(request, params.id, params.subsetKey);
}

export async function HEAD(request: NextRequest, context: Context) {
  const params = await context.params;
  return deliver(request, params.id, params.subsetKey);
}
