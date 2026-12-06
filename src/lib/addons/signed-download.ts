import "server-only";

import {
  PHIS_SIGNED_DOWNLOAD_MAX_SECONDS, PHIS_SIGNED_DOWNLOAD_MIN_SECONDS, PhisMediaStorageProbeFlag, type PhisSignedDownload,
} from "./contract.ts";
import type { MediaStorageProfileRecord } from "@/db/media-spaces";
import { createPhisMediaStorageServiceForProfile } from "@/lib/media-storage";
import { ensurePhiMediaStorageProfileProbe } from "@/lib/media-storage-profile-probe";

/**
 * Time-limited download addresses for an Add-on's private files (`storage:v1` and `assets:v1`
 * `signedDownloadUrl`): one seam, the media-storage Provider's `createDownloadUrl`, the counterpart of the
 * presigned upload plan. Core asks only a Profile whose recorded probe set `PresignedGet` -- a Provider that
 * claims the bit without the method is refused at probe -- and answers `null` everywhere else (the Local
 * storage, an S3 Add-on built before the method), so the Add-on streams the file through its own route.
 */

export type PhisSignedDownloadRequest = { expiresInSeconds: number; disposition: "attachment" | "inline"; filename: string | null };

/**
 * The options as asked, or the reason they are refused: a whole number of seconds within the bounds, an
 * `attachment` or `inline` disposition (absent: `attachment`), and a file name a header can carry -- no path,
 * no quote, no control character.
 */
export function readPhisSignedDownloadOptions(input: unknown): PhisSignedDownloadRequest | string {
  if (!input || typeof input !== "object") return "signedDownloadUrl takes its options.";
  const { expiresInSeconds, disposition, filename } = input as Record<string, unknown>;
  if (!Number.isInteger(expiresInSeconds) || (expiresInSeconds as number) < PHIS_SIGNED_DOWNLOAD_MIN_SECONDS
    || (expiresInSeconds as number) > PHIS_SIGNED_DOWNLOAD_MAX_SECONDS) {
    return `expiresInSeconds is a whole number from ${PHIS_SIGNED_DOWNLOAD_MIN_SECONDS} to ${PHIS_SIGNED_DOWNLOAD_MAX_SECONDS}.`;
  }
  if (disposition !== undefined && disposition !== "attachment" && disposition !== "inline") return "disposition is attachment or inline.";
  if (filename !== undefined && (typeof filename !== "string" || filename.trim() === "" || filename.length > 255
    || /[\x00-\x1f\x7f"\\/]/u.test(filename))) {
    return "filename is 1 to 255 characters without a path, a quote or a control character.";
  }
  return { expiresInSeconds: expiresInSeconds as number, disposition: (disposition ?? "attachment") as "attachment" | "inline", filename: (filename as string | undefined) ?? null };
}

/** Whether a Profile's recorded probe says it hands out signed download addresses; probing once where nothing was recorded. */
export async function phisMediaStorageProfilePresignsGet(profile: MediaStorageProfileRecord, siteKey: string): Promise<boolean> {
  const probe = await ensurePhiMediaStorageProfileProbe(profile, siteKey);
  return probe !== null && (probe.flags & PhisMediaStorageProbeFlag.PresignedGet) !== 0;
}

/**
 * A signed address for one object the caller has already found to exist -- the Provider checks no
 * existence; `null` where the Profile cannot presign, or the Provider answers none.
 */
export async function createPhisSignedDownload(input: {
  profile: MediaStorageProfileRecord;
  siteKey: string;
  storageKey: string;
  contentType: string;
  fileName: string;
  request: PhisSignedDownloadRequest;
}): Promise<PhisSignedDownload | null> {
  if (!await phisMediaStorageProfilePresignsGet(input.profile, input.siteKey)) return null;
  const service = await createPhisMediaStorageServiceForProfile(input.profile, input.siteKey);
  const expiresAt = new Date(Date.now() + input.request.expiresInSeconds * 1000).toISOString();
  return service.createDownloadUrl({
    storageKey: input.storageKey,
    expiresAt,
    contentType: input.contentType,
    disposition: input.request.disposition,
    fileName: input.request.filename ?? input.fileName,
  });
}
