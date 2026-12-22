import { NextRequest, NextResponse } from "next/server";

import { getMediaAssetBySiteAndId } from "@/db/media";
import { normalizePhiImageAssetVariantKey } from "@/lib/constants/media";
import { ensureImageAssetVariant } from "@/lib/image-variants";
import { getMediaStorageProfile } from "@/db/media-spaces";
import { readThreadMessageAsset } from "@/db/threads";
import { requireSiteAuthenticatedApiContext } from "@/lib/guards/site-admin-api";
import { openPhisMediaStorageForRoute } from "@/lib/media-storage-route";
import { parseStrictPositiveInt } from "@/lib/helpers/request";

export const dynamic = "force-dynamic";

/**
 * The bytes of one attachment, reached through the message that names it.
 *
 * One route for all of it. A customer's upload in their own User Space, a Supporter's in theirs, a file
 * an Add-on imported into its own Space -- the reader is decided the same way each time, because none of
 * the questions this route asks is about where the bytes sit. Who may read an attachment is who may read
 * the message it hangs on, and that answer is the thread's own predicate, asked once
 * ([design/THREADS.md](../../../../../../../../design/THREADS.md) section 5).
 *
 * Such an Asset's delivery policy is `Internal`, set when it was attached. No address reaches it by its
 * own id, whichever Space holds it, so this is the only way to its bytes -- and every part of the
 * address is checked against the others, which is why guessing an id gets nowhere the thread has not
 * already admitted the reader to.
 *
 * `?variant=<key>` asks for a rendition of an image instead of the original: the numeric
 * `PhiImageAssetVariantKey`, the same key the media variants route takes in its path. It is made only
 * after the reader has been admitted, because the variants route refuses an `Internal` Asset to any
 * browser. An unknown key is a 400; a file that is no image, or a rendition that cannot be made, is
 * answered with the original, as without the parameter.
 *
 * Streamed rather than read: delivery only moves bytes, and holding the object would make the largest
 * one a Site accepts the memory a single download costs.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ threadId: string; messageId: string; assetId: string }> },
) {
  const { context, error } = await requireSiteAuthenticatedApiContext(request);
  if (error) {
    return error;
  }
  const site = context?.site;
  const userId = context?.session?.userId ?? null;
  if (!site || userId == null) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }

  const rawVariant = request.nextUrl.searchParams.get("variant");
  const variantKey = rawVariant == null ? null : normalizePhiImageAssetVariantKey(rawVariant);
  if (rawVariant != null && variantKey == null) {
    return NextResponse.json({ error: "Unknown variant." }, { status: 400 });
  }

  const { threadId, messageId, assetId } = await params;
  const ids = {
    threadId: parseStrictPositiveInt(threadId),
    messageId: parseStrictPositiveInt(messageId),
    assetId: parseStrictPositiveInt(assetId),
  };
  if (ids.threadId == null || ids.messageId == null || ids.assetId == null) {
    return new NextResponse(null, { status: 404 });
  }

  const link = await readThreadMessageAsset({
    siteId: site.id,
    reader: { kind: "user", userId },
    threadId: ids.threadId,
    messageId: ids.messageId,
    assetId: ids.assetId,
  });
  // Out of reach and absent answer alike. Anything else would say that a conversation exists.
  if (!link) {
    return new NextResponse(null, { status: 404 });
  }

  const asset = await getMediaAssetBySiteAndId(site.id, link.assetId);
  if (!asset) {
    return new NextResponse(null, { status: 404 });
  }
  if (variantKey != null) {
    const variant = await ensureImageAssetVariant(asset, variantKey, site.key).catch(() => null);
    const body = variant ? await variant.storage.getObjectStream(variant.storageKey) : null;
    if (variant && body) {
      return new NextResponse(body, {
        status: 200,
        headers: {
          "content-type": variant.head.contentType || variant.contentType,
          "content-length": String(variant.head.byteSize),
          // Per reader like the original, but a rendition never changes under its key.
          "cache-control": "private, max-age=300",
          "content-disposition": "inline",
          "x-content-type-options": "nosniff",
        },
      });
    }
  }
  const profile = await getMediaStorageProfile(site.id, asset.storageProfileId);
  if (!profile) {
    return new NextResponse(null, { status: 404 });
  }
  const openedStorage = await openPhisMediaStorageForRoute(profile, site.key);
  if (openedStorage.refusal) return openedStorage.refusal;
  const storage = openedStorage.storage;
  const head = await storage.headObject(asset.storageKey);
  const body = head ? await storage.getObjectStream(asset.storageKey) : null;
  if (!head || !body) {
    return new NextResponse(null, { status: 404 });
  }

  return new NextResponse(body, {
    status: 200,
    headers: {
      "content-type": head.contentType || asset.contentType,
      "content-length": String(head.byteSize),
      // Never cached by anything in front of the Site: what may be read here is a per-reader answer.
      "cache-control": "private, no-store",
      "content-disposition": `attachment; filename="${encodeURIComponent(asset.originalName)}"`,
    },
  });
}
