import "server-only";

import { createHash } from "node:crypto";

import { getMediaAssetBySiteAndChecksum, updateMediaAsset } from "@/db/media";
import {
  isSiteMediaFullFor,
  resolveEffectiveMediaQuotaBytes,
  getMediaStorageProfile,
  PhiMediaDeliveryPolicy,
  PhiMediaLifecycleStatus,
  resolveAuthorizedMediaSpace,
  type MediaSpaceResolution,
} from "@/db/media-spaces";
import { getUserProfileByUserId, upsertUserProfile } from "@/db/user-profiles";
import { getUserSiteAvatar, setUserSiteAvatar } from "@/db/user-site-avatars";
import { withTransaction } from "@/lib/db";
import { logRuntimeEvent } from "@/lib/log";
import { inspectPhiMediaObject } from "@/lib/media-content-check";
import { fetchPhisOutbound, type PhisOutboundPolicy } from "@/lib/outbound-fetch";
import {
  fillEmptyNames,
  hasExternalProfileData,
  namesFromGraphMe,
  type ExternalProfile,
} from "@/lib/site-auth/external-profile";
import { openSiteMediaWriteStorage, putSiteMediaObject, recordSiteMediaAsset } from "@/lib/site-media-write";

/*
 * What a provider sign-in does with the profile the provider handed over: fills EMPTY names and, where
 * the Site has User Spaces and the person has no avatar yet, takes the provider's picture as an Asset of
 * their own User Space. Nothing here ever overwrites, and nothing here may fail a login: the caller runs
 * it after the session exists and every failure is logged and dropped.
 */

/** A provider picture is a few hundred KB at most; more than this is not an avatar. */
export const EXTERNAL_PICTURE_MAX_BYTES = 2 * 1024 * 1024;

const PICTURE_POLICIES: Record<string, PhisOutboundPolicy> = {
  google: {
    protocols: ["https:"],
    ports: "default",
    hosts: ["lh3.googleusercontent.com", "lh4.googleusercontent.com", "lh5.googleusercontent.com", "lh6.googleusercontent.com"],
    maxRedirects: 2,
    headersTimeoutMs: 5_000,
    idleTimeoutMs: 5_000,
  },
  github: {
    protocols: ["https:"],
    ports: "default",
    hosts: ["avatars.githubusercontent.com"],
    maxRedirects: 2,
    headersTimeoutMs: 5_000,
    idleTimeoutMs: 5_000,
  },
};

/** Graph is asked with a bearer token, so it is asked on its own host only and never redirected. */
const GRAPH_POLICY: PhisOutboundPolicy = {
  protocols: ["https:"],
  ports: "default",
  hosts: ["graph.microsoft.com"],
  maxRedirects: 0,
  headersTimeoutMs: 5_000,
  idleTimeoutMs: 5_000,
};

const GRAPH_ME_URL = "https://graph.microsoft.com/v1.0/me?$select=givenName,surname";
const GRAPH_PHOTO_URL = "https://graph.microsoft.com/v1.0/me/photo/$value";

async function readLimitedBody(
  response: Awaited<ReturnType<typeof fetchPhisOutbound>>,
  maxBytes: number,
) {
  try {
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`The provider answered ${response.status}.`);
    }
    if (Number(response.headers["content-length"] ?? 0) > maxBytes) {
      throw new Error("The picture is larger than the limit.");
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      length += chunk.length;
      if (length > maxBytes) throw new Error("The picture is larger than the limit.");
      chunks.push(chunk);
    }
    return { body: Buffer.concat(chunks, length), contentType: String(response.headers["content-type"] ?? "") };
  } finally {
    response.discard();
  }
}

/** The picture's bytes from the provider's own host, within the byte limit and a hard time limit. */
export async function downloadProviderPicture(input: {
  providerKey: string;
  pictureUrl: string | null;
  graphAccessToken: string | null;
  maxBytes: number;
}): Promise<{ body: Buffer; contentType: string } | null> {
  const signal = AbortSignal.timeout(15_000);
  if (input.providerKey === "microsoft") {
    if (!input.graphAccessToken) return null;
    const response = await fetchPhisOutbound(GRAPH_PHOTO_URL, GRAPH_POLICY, {
      signal,
      headers: { authorization: `Bearer ${input.graphAccessToken}`, accept: "image/*" },
    });
    // 404: the account has no photo, which is an answer and not a failure.
    if (response.status === 404) {
      response.discard();
      return null;
    }
    return readLimitedBody(response, input.maxBytes);
  }
  const policy = PICTURE_POLICIES[input.providerKey];
  if (!policy || !input.pictureUrl) return null;
  const response = await fetchPhisOutbound(input.pictureUrl, policy, { signal, headers: { accept: "image/*" } });
  return readLimitedBody(response, input.maxBytes);
}

type PictureSite = { id: number; key: string };

export type PictureDeps = {
  resolveSpace(siteId: number, userId: number): Promise<MediaSpaceResolution>;
  getAvatar(userId: number, siteId: number): Promise<unknown>;
  download: typeof downloadProviderPicture;
  /** Stores the bytes as an Asset of the user's Space and binds it; the asset id, or why not. */
  store(input: {
    site: PictureSite;
    userId: number;
    providerKey: string;
    space: Extract<MediaSpaceResolution, { ok: true }>;
    body: Buffer;
    contentType: string;
  }): Promise<{ assetId: number } | { refused: string }>;
};

async function storeAndBindPicture(input: Parameters<PictureDeps["store"]>[0]): ReturnType<PictureDeps["store"]> {
  const { site, userId, space: resolved, body } = input;
  const { space, config } = resolved;
  const inspection = await inspectPhiMediaObject({
    body,
    declaredContentType: input.contentType || "application/octet-stream",
    space,
    mediaConfig: config,
  });
  if (!inspection.ok) return { refused: inspection.code };
  // An avatar is a raster picture; an SVG is a document and is not taken from outside.
  if (!inspection.contentType.startsWith("image/") || inspection.contentType.includes("svg")) {
    return { refused: "not_a_raster_image" };
  }
  const profile = await getMediaStorageProfile(site.id, space.defaultStorageProfileId);
  if (!profile) return { refused: "storage_profile_unavailable" };
  const opened = await openSiteMediaWriteStorage(site, profile);
  if ("reason" in opened) return { refused: opened.reason };

  const sha256 = createHash("sha256").update(body).digest("hex");
  let asset = await getMediaAssetBySiteAndChecksum(site.id, space.id, { algorithm: "sha256", value: sha256 });
  if (asset && asset.lifecycleStatus !== PhiMediaLifecycleStatus.Ready) asset = null;
  if (!asset) {
    // Early answers so a picture is not written just to be refused; the reservation below decides.
    const quota = resolveEffectiveMediaQuotaBytes(space, config);
    if (await isSiteMediaFullFor(site.id, body.byteLength)) return { refused: "site_media_quota_exceeded" };
    if (quota !== null && space.usedBytes + space.reservedBytes + body.byteLength > quota) {
      return { refused: "media_quota_exceeded" };
    }
    const originalName = `${input.providerKey}-profile-picture`;
    const written: { discard?: () => Promise<void> } = {};
    try {
      // Written first: no transaction or Site lock is held while the Provider takes the bytes.
      const object = await putSiteMediaObject({
        site, storage: opened.storage, source: { body }, contentType: inspection.contentType, originalName, written,
      });
      // Quota and the Storage Profile apply as for any upload: a full Space refuses and nothing is booked.
      const recorded = await withTransaction((db) => recordSiteMediaAsset(db, {
        site, space, profile, inspection, object, folderId: null, originalName,
        title: null, altText: null, actorUserId: userId,
        meta: { source: "provider-profile-picture", provider: input.providerKey },
      }));
      if (typeof recorded === "string") {
        await written.discard?.();
        return { refused: recorded === "site-full" ? "site_media_quota_exceeded" : "media_quota_exceeded" };
      }
      asset = recorded;
    } catch (error) {
      await written.discard?.();
      throw error;
    }
  }
  // Someone may have chosen a picture while the bytes came in; theirs stands.
  if (await getUserSiteAvatar(userId, site.id)) return { refused: "avatar_appeared" };
  const binding = await setUserSiteAvatar({ userId, siteId: site.id, assetId: asset.id });
  if (!binding) return { refused: "bind_failed" };
  // As `PUT /api/site/account/avatar`: an avatar is public, and binding one says so.
  if (asset.deliveryPolicy !== PhiMediaDeliveryPolicy.Public) {
    await updateMediaAsset({
      siteId: site.id, spaceId: space.id, assetId: asset.id, updatedByUserId: userId,
      deliveryPolicy: PhiMediaDeliveryPolicy.Public,
    });
  }
  return { assetId: asset.id };
}

const defaultPictureDeps: PictureDeps = {
  resolveSpace: (siteId, userId) =>
    resolveAuthorizedMediaSpace({ siteId, userId, requestedSpaceId: "user", intent: "read" }),
  getAvatar: getUserSiteAvatar,
  download: downloadProviderPicture,
  store: storeAndBindPicture,
};

export type PictureOutcome =
  | "adopted"
  | "no_picture"
  | "avatar_unavailable"
  | "has_avatar"
  | "no_image"
  | "refused";

/**
 * The provider's picture as the person's avatar on this Site -- only where the Site's User Space is
 * available and the person has no avatar here. The gate is asked before anything is fetched.
 */
export async function adoptExternalPicture(
  input: { site: PictureSite; userId: number; providerKey: string; profile: ExternalProfile },
  deps: PictureDeps = defaultPictureDeps,
): Promise<PictureOutcome> {
  const { site, userId, providerKey, profile } = input;
  const hasSource = providerKey === "microsoft" ? Boolean(profile.graphAccessToken) : Boolean(profile.pictureUrl);
  if (!hasSource) return "no_picture";
  const resolution = await deps.resolveSpace(site.id, userId);
  if (!resolution.ok) return "avatar_unavailable";
  if (await deps.getAvatar(userId, site.id)) return "has_avatar";
  const maxBytes = Math.min(
    EXTERNAL_PICTURE_MAX_BYTES,
    resolution.config.maxObjectBytes > 0 ? resolution.config.maxObjectBytes : EXTERNAL_PICTURE_MAX_BYTES,
  );
  const downloaded = await deps.download({
    providerKey, pictureUrl: profile.pictureUrl, graphAccessToken: profile.graphAccessToken, maxBytes,
  });
  if (!downloaded) return "no_image";
  const stored = await deps.store({
    site, userId, providerKey, space: resolution, body: downloaded.body, contentType: downloaded.contentType,
  });
  if ("refused" in stored) {
    logRuntimeEvent("info", "auth.provider.picture_refused", {
      message: "A provider picture was not taken.",
      siteKey: site.key, userId, meta: { provider: providerKey, reason: stored.refused },
    });
    return "refused";
  }
  return "adopted";
}

export type NamesDeps = {
  getProfile: typeof getUserProfileByUserId;
  writeProfile: typeof upsertUserProfile;
};

/** Fills the empty ones of first name, last name and display name; a filled field is never touched. */
export async function adoptExternalNames(
  input: { userId: number; profile: Pick<ExternalProfile, "firstName" | "lastName" | "displayName"> },
  deps: NamesDeps = { getProfile: getUserProfileByUserId, writeProfile: upsertUserProfile },
) {
  if (!input.profile.firstName && !input.profile.lastName && !input.profile.displayName) return false;
  const stored = await deps.getProfile(input.userId);
  const filled = fillEmptyNames(stored, input.profile);
  if (!filled) return false;
  await deps.writeProfile({
    userId: input.userId,
    firstName: filled.firstName,
    lastName: filled.lastName,
    companyName: stored?.companyName ?? null,
    // Absent leaves the stored display name alone, which is all a sign-in may do to a filled one.
    ...(filled.displayName !== (stored?.displayName ?? null) ? { displayName: filled.displayName } : {}),
  });
  return true;
}

async function readGraphNames(token: string) {
  const response = await fetchPhisOutbound(GRAPH_ME_URL, GRAPH_POLICY, {
    signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  try {
    if (response.status < 200 || response.status >= 300) throw new Error(`Graph answered ${response.status}.`);
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      length += chunk.length;
      if (length > 64 * 1024) throw new Error("Graph's answer is larger than expected.");
      chunks.push(chunk);
    }
    return namesFromGraphMe(JSON.parse(Buffer.concat(chunks, length).toString("utf8")));
  } finally {
    response.discard();
  }
}

/**
 * Everything a provider sign-in may take over, run after the session is established. Never throws: a
 * failing step is logged and the next one still runs.
 */
export async function adoptExternalProfile(input: {
  site: PictureSite;
  userId: number;
  providerKey: string;
  profile: ExternalProfile | null | undefined;
}) {
  const { site, userId, providerKey } = input;
  if (!input.profile || !hasExternalProfileData(input.profile)) return;
  let profile = input.profile;
  const fail = (step: string, error: unknown) => {
    logRuntimeEvent("warn", "auth.provider.profile_failed", {
      message: "A provider's profile data could not be taken over; the login is not affected.",
      siteKey: site.key, userId,
      meta: { provider: providerKey, step, reason: error instanceof Error ? error.message : "unknown" },
    });
  };
  try {
    // Microsoft's ID token carries the names only as optional claims; Graph is asked only where the
    // installation's scopes brought a token for it, and only when the claims left a name empty.
    if (providerKey === "microsoft" && profile.graphAccessToken && (!profile.firstName || !profile.lastName)) {
      const graph = await readGraphNames(profile.graphAccessToken);
      profile = { ...profile, firstName: profile.firstName ?? graph.firstName, lastName: profile.lastName ?? graph.lastName };
    }
  } catch (error) {
    fail("graph_names", error);
  }
  try {
    await adoptExternalNames({ userId, profile });
  } catch (error) {
    fail("names", error);
  }
  try {
    await adoptExternalPicture({ site, userId, providerKey, profile });
  } catch (error) {
    fail("picture", error);
  }
}
